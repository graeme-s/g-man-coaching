// add_calendar_event (issue #55, group "calendar", tier "tell") and the undo of it.
// Every request goes through guardedWrite() in writes.ts, which enforces the category list, the field list and the
// ownership fields. Nothing in this file talks to intervals.icu with a non-GET request directly.
//
// WHAT THE TOOL DOES
//   - Creates ONE calendar entry (sick, injured, holiday, note or a race) with POST /api/v1/athlete/{id}/events?upsertOnUid=true.
//   - Every entry gets uid = "gman-<category>-<start date>-<name slug>", the SAME value in external_id, and the tag "g-man".
//     Because the uid is worked out from the content, asking for the same entry twice updates it instead of duplicating it.
//   - Tier "tell": Claude writes, then tells the athlete in one line what it added and that it can be undone.
//   - Edit and delete tools are NOT built (the ticket does not ask for them). Undo is the only way an event is removed.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Event / EventEx schemas; none seen in a live response yet)
//   - POST events?upsertOnUid=true is the only call that creates (the `upsertOnUid` query is REQUIRED by the spec).
//     The spec corrects the older wish list: `external_id` matching only works for OAuth apps, we use an API key.
//   - Body fields we send: category, start_date_local ("YYYY-MM-DDT00:00:00"), end_date_local (same shape, optional),
//     name, description (optional), uid, external_id, tags. The answer is the saved Event, with its numeric `id`.
//   - UNCONFIRMED: whether an upsert replaces the whole event or only the fields we send. We always send every field we
//     want, and undo of an upsert sends the previous values of the same fields.
//   - Finding an existing entry (to show "this will update", and to keep the previous version for undo) is a GET of
//     events?oldest=<start>&newest=<start>, filtered on uid. The uid contains the start date, so the entry is on that day.
//     If that look-up fails the write is REFUSED (we cannot keep an undo copy).
//   - DELETE events/{id} (single id) is used only by undo, after the event's uid and tag have been checked.
import { z } from "zod";
import { IntervalsError, intervalsGet, shiftDate, type FetchFn } from "./intervals";
import { CALENDAR_CATEGORIES, GMAN_PREFIX, GMAN_TAG, clearCalendarCache } from "./calendar";
import {
  WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, isGmanOwned, newUndoKey, putUndo,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 1000;

export const calendarEventInput = {
  category: z.enum(CALENDAR_CATEGORIES).describe("SICK, INJURED, HOLIDAY, NOTE, or RACE_A / RACE_B / RACE_C. Nothing else is accepted (never WORKOUT or PLAN)"),
  start_date: z.string().describe("First day, YYYY-MM-DD (the athlete's local date)"),
  end_date: z.string().optional().describe("Last day, YYYY-MM-DD, for entries that span days (illness, holiday). Omit for a single day"),
  name: z.string().describe("Short title, e.g. \"Flu\" or \"Club TT\" (max 100 characters)"),
  description: z.string().optional().describe("Optional longer text (max 1000 characters)"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be added, write nothing. Pass false to really write"),
};

// A valid calendar date written as YYYY-MM-DD (rejects 2026-02-31 and the like).
const validDate = (d: string) => DATE.test(d) && shiftDate(d, 0) === d;

// "Flu / chest infection!" -> "flu-chest-infection". Plain lower-case letters, digits and dashes, at most 40 characters.
export function slugify(name: string): string {
  const s = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s || "entry";
}

// The ownership id: gman-<category>-<start date>-<name slug>, e.g. gman-sick-2026-11-02-flu. The same content gives the same uid.
export const calendarUid = (category: string, start: string, name: string) =>
  `${GMAN_PREFIX}${category.toLowerCase().replace(/_/g, "")}-${start}-${slugify(name)}`;

// Only these fields are ever copied from an existing event into the undo copy (the same list the guard allows).
const keepFields = (e: any): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const f of ["category", "start_date_local", "end_date_local", "name", "description", "uid", "external_id", "tags"]) {
    if (e?.[f] !== undefined && e[f] !== null) out[f] = e[f];
  }
  return out;
};

// Find the event with this uid on its start day. Throws if the call fails (the caller refuses to write then).
async function findByUid(env: WriteEnv, uid: string, startDate: string, fetchFn?: FetchFn): Promise<any | undefined> {
  const list = await intervalsGet(env, `events?oldest=${startDate}&newest=${startDate}`, fetchFn);
  if (!Array.isArray(list)) throw new Error("Unexpected response from intervals.icu");
  return list.find((e: any) => e?.uid === uid);
}

export async function addCalendarEventTool(
  env: WriteEnv,
  args: { category: (typeof CALENDAR_CATEGORIES)[number]; start_date: string; end_date?: string; name: string; description?: string; dry_run?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false; // anything but an explicit false is a dry run
  if (!(CALENDAR_CATEGORIES as readonly string[]).includes(args.category)) {
    throw new WriteRefused(`Refused: category must be one of ${CALENDAR_CATEGORIES.join(", ")}. Nothing was written.`);
  }
  if (!validDate(args.start_date)) throw new WriteRefused("Refused: start_date must be a real date written YYYY-MM-DD.");
  if (args.end_date !== undefined && (!validDate(args.end_date) || args.end_date < args.start_date)) {
    throw new WriteRefused("Refused: end_date must be a real date written YYYY-MM-DD, not before start_date.");
  }
  const name = args.name.trim();
  if (name === "" || name.length > MAX_NAME) throw new WriteRefused(`Refused: name must be 1 to ${MAX_NAME} characters.`);
  const description = args.description?.trim();
  if (description && description.length > MAX_DESCRIPTION) throw new WriteRefused(`Refused: description is longer than ${MAX_DESCRIPTION} characters.`);

  const uid = calendarUid(args.category, args.start_date, name);
  const body: Record<string, unknown> = {
    category: args.category,
    start_date_local: `${args.start_date}T00:00:00`,
    ...(args.end_date && args.end_date !== args.start_date ? { end_date_local: `${args.end_date}T00:00:00` } : {}),
    name,
    ...(description ? { description } : {}),
    uid,
    external_id: uid,
    tags: [GMAN_TAG],
  };
  const req: WriteRequest = { method: "POST", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events`, query: { upsertOnUid: true }, body };
  const { path } = checkWrite(env, req); // the same checks a real write must pass (also proves the group is on)

  // Is there already one with this uid? Then this is an update, and undo must restore the old version.
  let existing: any;
  try {
    existing = await findByUid(env, uid, args.start_date, fetchFn);
  } catch {
    throw new Error("Could not check intervals.icu for an existing entry, so nothing was written (no undo copy could be kept).");
  }
  if (existing && !isGmanOwned(existing)) {
    throw new WriteRefused(`Refused: an event with uid ${uid} exists but is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  }
  const span = body.end_date_local ? `${args.start_date} to ${args.end_date}` : args.start_date;
  const line = `${existing ? "Updated" : "Added"} ${args.category} ${span}: ${name}`;
  const base = { event: body, uid, replaces_existing: !!existing, ...(existing ? { previous_version: keepFields(existing) } : {}) };

  if (dryRun) {
    return asResult({ ...base, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });
  }

  const kv = env.OAUTH_KV;
  if (!kv) throw new WriteRefused("refused: the undo log (KV) is not available, so nothing was written");
  // Log first (a failed log means NO write). For an update the log holds the previous version; for a new entry, nothing.
  const key = newUndoKey(now);
  const entry: UndoEntry = {
    tool: "add_calendar_event", time: now.toISOString(), group: "calendar",
    endpoint: { method: "POST", path, query: { upsertOnUid: true } },
    previous: existing ? keepFields(existing) : {}, new: body, before_record: existing ?? null, undoable: true,
  };
  try { await putUndo(kv, key, entry); } catch { throw new WriteRefused("refused: could not save the undo log, so nothing was written"); }
  let saved: any;
  try {
    saved = await guardedWrite(env, req, fetchFn);
  } catch (err) {
    try { await kv.delete(key); } catch { /* the entry stays: harmless */ }
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused the calendar entry (status ${err.status}); nothing was changed`);
    throw err;
  }
  await clearCalendarCache(env); // so get_calendar shows the new entry at once
  return asResult({
    ...base, dry_run: false, undoable: true, event_id: saved?.id,
    summary: `${line} (written, can be undone)`,
  });
}

// ---------------------------------------------------------------------------------------------
// UNDO of add_calendar_event (called by undo_last_write in writetools.ts)
//   new entry      -> delete that one event (only if its uid starts with "gman-" AND it has the "g-man" tag)
//   updated entry  -> upsert the previous version back
// Refuses if the event was edited by hand since (we would overwrite a newer decision).
// ---------------------------------------------------------------------------------------------
export async function undoCalendarEvent(
  env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date(),
) {
  const kv = env.OAUTH_KV;
  if (!kv) throw new WriteRefused("The undo log (KV) is not available.");
  const uid = String(entry.new.uid ?? "");
  const startDate = String(entry.new.start_date_local ?? "").slice(0, 10);
  if (!uid.startsWith(GMAN_PREFIX) || !DATE.test(startDate)) throw new WriteRefused("Undo of this calendar entry is not possible: its log record is incomplete.");

  let current: any;
  try { current = await findByUid(env, uid, startDate, fetchFn); } catch {
    throw new Error("Could not read the calendar from intervals.icu, so nothing was changed.");
  }
  const base = { undoing: { tool: entry.tool, time: entry.time }, uid };
  if (!current) {
    return { markUndone: !dryRun, data: { ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: `The entry ${uid} is already gone from the calendar (nothing to undo).` } };
  }
  if (!isGmanOwned(current)) {
    throw new WriteRefused(`Refused: the event ${uid} is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  }
  const drifted = ["name", "description", "category"].filter((f) => (current[f] ?? undefined) !== (entry.new[f] ?? undefined));
  if (drifted.length > 0) {
    throw new WriteRefused(`Refused: the calendar entry was changed again since (${drifted.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
  }

  const restoring = !!entry.before_record;
  let req: WriteRequest;
  if (restoring) {
    req = { method: "POST", path: entry.endpoint.path, query: { upsertOnUid: true }, body: entry.previous };
  } else {
    if (!Number.isInteger(current.id)) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be deleted.");
    req = { method: "DELETE", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events/${current.id}` };
  }
  const { path } = checkWrite(env, req);
  const line = restoring ? `Undo: restored the previous version of ${uid}` : `Undo: removed the calendar entry ${uid}`;
  const answer = { ...base, restored_previous_version: restoring, request: describeRequest(req, path) };
  if (dryRun) return { markUndone: false, data: { ...answer, dry_run: true, undoable: false, summary: `${line} (dry run, nothing written)` } };

  const key = newUndoKey(now);
  const log: UndoEntry = {
    tool: "undo_last_write", time: now.toISOString(), group: "calendar",
    endpoint: { method: req.method, path, query: req.query }, previous: keepFields(current), new: restoring ? entry.previous : {},
    before_record: current, undoable: false,
  };
  try { await putUndo(kv, key, log); } catch { throw new WriteRefused("refused: could not save the undo log, so nothing was written"); }
  try {
    await guardedWrite(env, req, fetchFn);
  } catch (err) {
    try { await kv.delete(key); } catch { /* harmless */ }
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused the undo (status ${err.status}); nothing was changed`);
    throw err;
  }
  await clearCalendarCache(env);
  return { markUndone: true, data: { ...answer, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
