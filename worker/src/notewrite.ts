// add_activity_note and set_activity_feedback (issue #63, group "notes", tier "tell") and the undo of the feedback.
// Every request goes through guardedWrite() in writes.ts, which enforces the endpoint list and the field lists.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Activity / NewActivityMsg schemas; not yet seen in a live write)
//   - POST /api/v1/activity/{id}/messages   body { content }   (operation sendActivityMessage). The API has NO call that
//     deletes or edits an activity message, so a note can NEVER be undone: its undo-log record says `undoable: false`.
//   - PUT /api/v1/activity/{id}   body: ONLY icu_rpe, feel, tags   (operation updateActivity). The spec says
//     "Strava activities cannot be updated", so a Strava activity is refused up front (source "STRAVA", see
//     isStravaSource in duplicates.ts). If intervals.icu still refuses, we report it once and NEVER retry.
//   - icu_rpe  (whole number). CONFIRMED live 2 Dec 2026: 1 to 10, whole numbers only (set 9 by hand, stored 9).
//   - feel     (whole number). CONFIRMED live 2 Dec 2026: set "Good" by hand, stored 2. The screen's five words, best first:
//     1 Strong, 2 Good, 3 Normal, 4 Poor, 5 Weak (LOW = GOOD). The tool takes the WORD and converts it (FEEL_WORDS in
//     writes.ts), so Claude can never pick the wrong end of the scale.
//   - tags     (list of text). Read first, new ones added, the merged list written back. A tag is never removed, except
//     by undo, and then only the tags this write added.
//   - UNCONFIRMED: that the PUT changes only the fields sent (the wellness PUT is documented to do so, this one is not),
//     and that sending null clears RPE / feel (used only by undo, when the value was not set before). After a write we
//     read the activity back and report anything that did not stick in `not_applied`.
//   - icu_athlete_id on the activity = whose activity it is; we refuse if it is present and is not the configured athlete.
import { z } from "zod";
import { IntervalsError, intervalsGetRoot, type FetchFn } from "./intervals";
import { isStravaSource } from "./duplicates";
import {
  FEEL_RANGE, FEEL_WORDS, MAX_NOTE_CHARS, feelNumber, feelWord, type FeelWord, RPE_RANGE, WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, dropUndo, keepUnknownWrite, newUndoKey, provedNotWritten, putUndo, undoLogOf,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const ID = /^[A-Za-z0-9]+$/;
const MAX_NEW_TAGS = 10;
const MAX_TAG_CHARS = 50;

const idField = z.string().describe("The activity id (from get_activity or list_activities, e.g. \"i12345678\"), never \"latest\"");
const dryRunField = z.boolean().optional().describe("Default TRUE: only show what would be written, write nothing. Pass false to really write");

export const noteInput = {
  activity_id: idField,
  text: z.string().describe(`The note: training content only (tactics, numbers, lessons), up to ${MAX_NOTE_CHARS} characters`),
  dry_run: dryRunField,
};
export const feedbackInput = {
  activity_id: idField,
  rpe: z.number().int().min(RPE_RANGE.min).max(RPE_RANGE.max).optional().describe(`Rate of perceived exertion, a whole number ${RPE_RANGE.min} (very easy) to ${RPE_RANGE.max} (maximal)`),
  feel: z.enum(FEEL_WORDS).optional().describe("How the athlete felt, as the word Intervals.icu shows: strong, good, normal, poor or weak (converted to the stored number for you)"),
  add_tags: z.array(z.string()).max(MAX_NEW_TAGS).optional().describe("Tags to ADD to the activity (existing tags are kept; nothing is ever removed)"),
  dry_run: dryRunField,
};

// Read the activity (a plain GET). Throws a clear message if it cannot be read or is not the athlete's.
async function readActivity(env: WriteEnv, id: string, fetchFn?: FetchFn): Promise<any> {
  if (!ID.test(id) || id.toLowerCase() === "latest") throw new WriteRefused("Refused: activity_id must be the activity's id (letters and digits), not \"latest\".");
  let raw: any;
  try {
    raw = await intervalsGetRoot(env, `activity/${id}`, fetchFn);
  } catch {
    throw new Error(`Could not read activity ${id} from intervals.icu, so nothing was written.`);
  }
  if (!raw || typeof raw !== "object") throw new Error(`Could not read activity ${id} from intervals.icu, so nothing was written.`);
  if (typeof raw.icu_athlete_id === "string" && raw.icu_athlete_id !== env.INTERVALS_ATHLETE_ID) {
    throw new WriteRefused("Refused: that activity does not belong to the configured athlete.");
  }
  return raw;
}

const stravaMessage = (id: string) =>
  `Refused: activity ${id} was imported from Strava, and intervals.icu does not allow Strava activities to be updated. ` +
  `RPE, feel and tags cannot be set on it. Nothing was written. (A note can still be added with add_activity_note.)`;

const tagsOf = (raw: any): string[] => (Array.isArray(raw?.tags) ? raw.tags.filter((t: unknown): t is string => typeof t === "string") : []);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------------------------------------
// add_activity_note
// ---------------------------------------------------------------------------------------------
export async function addActivityNoteTool(
  env: WriteEnv, args: { activity_id: string; text: string; dry_run?: boolean }, fetchFn?: FetchFn, now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false;
  const text = args.text.trim();
  if (text === "" || text.length > MAX_NOTE_CHARS) throw new WriteRefused(`Refused: the note must be 1 to ${MAX_NOTE_CHARS} characters.`);
  const raw = await readActivity(env, args.activity_id, fetchFn); // proves the activity exists and is the athlete's
  const req: WriteRequest = { method: "POST", path: `activity/${args.activity_id}/messages`, body: { content: text } };
  const { path } = checkWrite(env, req);
  const base = { activity_id: args.activity_id, activity_name: raw.name, content: text, undoable: false as const };
  const warning = "A note cannot be undone (intervals.icu has no way to delete an activity message). Correct a mistake with a follow-up note.";
  if (dryRun) {
    return asResult({ ...base, dry_run: true, request: describeRequest(req, path), warning, summary: `Note on ${args.activity_id} (dry run, nothing written; it could not be undone)` });
  }

  undoLogOf(env); // refuses when the undo log is missing
  // Logged BEFORE the write like every write, so the log shows the note even though it cannot be undone.
  const key = newUndoKey(now);
  const entry: UndoEntry = {
    tool: "add_activity_note", time: now.toISOString(), group: "notes", endpoint: { method: "POST", path },
    previous: {}, new: { content: text }, undoable: false,
  };
  await putUndo(env, key, entry);
  let saved: any;
  try {
    saved = await guardedWrite(env, req, fetchFn);
  } catch (err) {
    if (!provedNotWritten(err)) return keepUnknownWrite(env, key, entry, "the activity note", err);
    await dropUndo(env, key);
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused the note (${err.statusText}); nothing was written and it was not retried.`);
    throw err;
  }
  return asResult({ ...base, dry_run: false, message_id: saved?.id, warning, summary: `Note added to ${args.activity_id}. It cannot be undone; correct a mistake with a follow-up note.` });
}

// ---------------------------------------------------------------------------------------------
// set_activity_feedback
// ---------------------------------------------------------------------------------------------
export async function setActivityFeedbackTool(
  env: WriteEnv,
  args: { activity_id: string; rpe?: number; feel?: number | FeelWord; add_tags?: string[]; dry_run?: boolean },
  fetchFn?: FetchFn, now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false;
  if (args.rpe === undefined && args.feel === undefined && !args.add_tags?.length) {
    throw new WriteRefused("Refused: give at least one of rpe, feel or add_tags.");
  }
  // Range checks here too (not only in the tool schema), so a direct call is refused in the same way.
  if (args.rpe !== undefined && !(Number.isInteger(args.rpe) && args.rpe >= RPE_RANGE.min && args.rpe <= RPE_RANGE.max)) {
    throw new WriteRefused(`Refused: rpe must be a whole number from ${RPE_RANGE.min} to ${RPE_RANGE.max}.`);
  }
  // feel arrives as a word (strong ... weak) from Claude; a number is still accepted for direct calls.
  if (typeof args.feel === "string") {
    if (!(FEEL_WORDS as readonly string[]).includes(args.feel)) throw new WriteRefused(`Refused: feel must be one of ${FEEL_WORDS.join(", ")}.`);
    args = { ...args, feel: feelNumber(args.feel as FeelWord) };
  }
  if (args.feel !== undefined && !(Number.isInteger(args.feel) && (args.feel as number) >= FEEL_RANGE.min && (args.feel as number) <= FEEL_RANGE.max)) {
    throw new WriteRefused(`Refused: feel must be a whole number from ${FEEL_RANGE.min} to ${FEEL_RANGE.max}.`);
  }
  const wantTags = (args.add_tags ?? []).map((t) => String(t).trim());
  if (wantTags.length > MAX_NEW_TAGS || wantTags.some((t) => t === "" || t.length > MAX_TAG_CHARS)) {
    throw new WriteRefused(`Refused: add_tags must be at most ${MAX_NEW_TAGS} tags of 1 to ${MAX_TAG_CHARS} characters.`);
  }

  const raw = await readActivity(env, args.activity_id, fetchFn);
  if (isStravaSource(raw)) throw new WriteRefused(stravaMessage(args.activity_id)); // before anything else is prepared

  // What is there now (the "previous values" we return and log).
  const currentTags = tagsOf(raw);
  const previous = { icu_rpe: numOrNull(raw.icu_rpe), feel: numOrNull(raw.feel), tags: currentTags };

  // Work out what really changes. Tags: existing + new ones (a tag that is already there, ignoring case, is not added twice).
  const lower = new Set(currentTags.map((t) => t.toLowerCase()));
  const addedTags: string[] = [];
  for (const t of wantTags) if (!lower.has(t.toLowerCase())) { lower.add(t.toLowerCase()); addedTags.push(t); }
  const body: Record<string, unknown> = {};
  if (args.rpe !== undefined && args.rpe !== previous.icu_rpe) body.icu_rpe = args.rpe;
  if (args.feel !== undefined && args.feel !== previous.feel) body.feel = args.feel;
  if (addedTags.length > 0) body.tags = [...currentTags, ...addedTags];

  const base = { activity_id: args.activity_id, activity_name: raw.name, previous, added_tags: addedTags, undoable: true };
  if (Object.keys(body).length === 0) {
    return asResult({ ...base, dry_run: dryRun, nothing_to_change: true, no_change: true, summary: `Activity ${args.activity_id}: the values already match (nothing written)` });
  }
  const req: WriteRequest = { method: "PUT", path: `activity/${args.activity_id}`, body };
  const { path } = checkWrite(env, req);
  const parts: string[] = [];
  if ("icu_rpe" in body) parts.push(`RPE ${previous.icu_rpe ?? "unset"}→${body.icu_rpe}`);
  if ("feel" in body) parts.push(`feel ${feelWord(previous.feel) ?? "unset"}→${feelWord(body.feel)}`);
  if (addedTags.length) parts.push(`tags +${addedTags.join(", +")}`);
  const line = `Activity ${args.activity_id}: ${parts.join(", ")}`;
  if (dryRun) return asResult({ ...base, sent: body, dry_run: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });

  undoLogOf(env); // refuses when the undo log is missing
  const key = newUndoKey(now);
  const entry: UndoEntry = {
    tool: "set_activity_feedback", time: now.toISOString(), group: "notes", endpoint: { method: "PUT", path },
    // previous: old RPE and feel (only those changed) and the old tag list; new: what we sent; added_tags: what undo may remove.
    previous: {
      ...("icu_rpe" in body ? { icu_rpe: previous.icu_rpe } : {}), ...("feel" in body ? { feel: previous.feel } : {}),
      ...(addedTags.length ? { tags: currentTags, added_tags: addedTags } : {}),
    },
    new: body, before_record: raw, undoable: true,
  };
  await putUndo(env, key, entry);
  try {
    await guardedWrite(env, req, fetchFn); // ONE attempt. A refusal is reported, never retried.
  } catch (err) {
    if (!provedNotWritten(err)) return keepUnknownWrite(env, key, entry, `the update to activity ${args.activity_id}`, err);
    await dropUndo(env, key);
    if (err instanceof IntervalsError) {
      throw new Error(`intervals.icu refused the update (${err.statusText}); nothing was changed and it was not retried.`);
    }
    throw err;
  }
  // Read back: did the values stick?
  const notApplied: string[] = [];
  let verified = true;
  try {
    const after = await readActivity(env, args.activity_id, fetchFn);
    if ("icu_rpe" in body && after.icu_rpe !== body.icu_rpe) notApplied.push("icu_rpe");
    if ("feel" in body && after.feel !== body.feel) notApplied.push("feel");
    if (addedTags.length && !addedTags.every((t) => tagsOf(after).includes(t))) notApplied.push("tags");
  } catch { verified = false; }
  return asResult({
    ...base, sent: body, dry_run: false, not_applied: notApplied, ...(verified ? {} : { verification_failed: true }),
    summary: `${line} (written, can be undone${notApplied.length ? `; CHECK: ${notApplied.join(", ")} did not stick` : ""})`,
  });
}

// ---------------------------------------------------------------------------------------------
// UNDO of set_activity_feedback (called by undo_last_write). Restores RPE and feel, and removes ONLY the tags that
// write added (other tags, including ones added by hand since, stay). Refuses if RPE / feel were changed again since.
// ---------------------------------------------------------------------------------------------
export async function undoActivityFeedback(env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date()) {
  undoLogOf(env); // refuses when the undo log is missing
  const id = /^activity\/([A-Za-z0-9]+)$/.exec(entry.endpoint.path)?.[1];
  if (!id) throw new WriteRefused("Undo of this write is not possible: its log record is incomplete.");
  let raw: any;
  try { raw = await readActivity(env, id, fetchFn); } catch (err) {
    if (err instanceof WriteRefused) throw err;
    throw new Error("Could not read the activity from intervals.icu, so nothing was changed.");
  }
  if (isStravaSource(raw)) throw new WriteRefused(stravaMessage(id));

  const body: Record<string, unknown> = {};
  const drifted: string[] = [];
  for (const f of ["icu_rpe", "feel"]) {
    if (!(f in entry.new)) continue;
    if (numOrNull(raw[f]) !== entry.new[f]) drifted.push(f);
    body[f] = (entry.previous as any)[f] ?? null; // null = it was not set before
  }
  if (drifted.length > 0) {
    throw new WriteRefused(`Refused: ${drifted.join(", ")} was changed again since, so undo would overwrite that. Fix it by hand in intervals.icu.`);
  }
  const added = Array.isArray((entry.previous as any).added_tags) ? ((entry.previous as any).added_tags as string[]) : [];
  const current = tagsOf(raw);
  const remaining = current.filter((t) => !added.includes(t));
  const removed = current.filter((t) => added.includes(t));
  if (added.length > 0 && removed.length > 0) body.tags = remaining;
  const base = { undoing: { tool: entry.tool, time: entry.time }, activity_id: id, removed_tags: removed };
  if (Object.keys(body).length === 0) {
    return { markUndone: !dryRun, data: { ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `Activity ${id}: nothing left to undo (already back to the earlier values).` } };
  }
  const req: WriteRequest = { method: "PUT", path: entry.endpoint.path, body };
  const { path } = checkWrite(env, req);
  const line = `Undo on activity ${id}: ${[
    ..."icu_rpe" in body ? [`RPE ${raw.icu_rpe ?? "unset"}→${body.icu_rpe ?? "unset"}`] : [],
    ..."feel" in body ? [`feel ${raw.feel ?? "unset"}→${body.feel ?? "unset"}`] : [],
    ...removed.length && "tags" in body ? [`tags -${removed.join(", -")}`] : [],
  ].join(", ")}`;
  if (dryRun) return { markUndone: false, data: { ...base, sent: body, request: describeRequest(req, path), dry_run: true, undoable: false, summary: `${line} (dry run, nothing written)` } };

  const key = newUndoKey(now);
  const log: UndoEntry = {
    tool: "undo_last_write", time: now.toISOString(), group: "notes", endpoint: { method: "PUT", path },
    previous: { icu_rpe: numOrNull(raw.icu_rpe), feel: numOrNull(raw.feel), tags: current }, new: body, before_record: raw, undoable: false,
  };
  await putUndo(env, key, log);
  try {
    await guardedWrite(env, req, fetchFn);
  } catch (err) {
    if (!provedNotWritten(err)) return keepUnknownWrite(env, key, log, `the undo on activity ${id}`, err);
    await dropUndo(env, key);
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused the undo (${err.statusText}); nothing was changed and it was not retried.`);
    throw err;
  }
  return { markUndone: true, data: { ...base, sent: body, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
