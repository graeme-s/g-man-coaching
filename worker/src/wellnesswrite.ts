// set_wellness_notes (issue #64, group "wellness", tier "tell") and the undo of it.
// Every request goes through guardedWrite() in writes.ts, which enforces the field list (only the six subjective fields
// and comments; every device field throws) and the number ranges. Nothing here talks to intervals.icu with a PUT directly.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Wellness schema; none seen in a live write yet)
//   - PUT /api/v1/athlete/{id}/wellness/{date}  (operation updateWellness). CONFIRMED in the spec text: "Only fields
//     provided are changed", so we send ONLY the fields that really change and the record's device data is never touched.
//   - GET /api/v1/athlete/{id}/wellness/{date} reads the day first (previous values, current comments). A 404 means the day
//     has no record yet: treated as empty (the PUT then creates it). Any other failure means NOTHING is written.
//   - soreness, fatigue, stress, mood, motivation, injury are whole numbers (spec: integer int32). THE SCALE IS UNCONFIRMED:
//     the word -> number table, the 1..5 range and which direction is "good" all live in ONE place, wellnessscale.ts, and must be
//     calibrated by setting each field once by hand in Intervals and reading it back (see `raw_today` in a dry run)
//     BEFORE the `wellness` group is switched on.
//   - comments is text (spec: string). We read the current text, append ONE new line `[Claude 2 Dec] <text>` (the date of
//     writing in Europe/London, not the date of the record) and send the WHOLE merged text. Existing text is never replaced.
//     Writing the identical line twice in a row is skipped.
//   - UNCONFIRMED: that sending null clears a field. Used only by undo, for a field that was not set before.
//   - The wellness record also holds device data (weight, HRV, sleep, ...). We read it but keep only the subjective fields
//     and comments in the undo log, and never send anything else.
//   - Private: wellness comments are visible only to the athlete, unlike activity notes. Personal context belongs here.
import { z } from "zod";
import { getWellnessDay, shiftDate, todayFor, type FetchFn } from "./intervals";
import { SUBJECTIVE_FIELDS, WELLNESS_WORDS, numberToWord, wordToNumber, wordsFor, type SubjectiveField } from "./wellnessscale";
import {
  WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, logThenWrite,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_BACK_DAYS = 7; // today and up to 7 days back; never a future date
export const MAX_NEW_COMMENT = 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const wordField = (f: SubjectiveField, what: string) =>
  z.enum(wordsFor(f) as [string, ...string[]]).optional().describe(`${what}: one of ${wordsFor(f).join(", ")} (word to number mapping UNCONFIRMED, calibrate before enabling)`);

export const wellnessInput = {
  date: z.string().describe("The day the feeling belongs to, YYYY-MM-DD (Europe/London): today or up to 7 days back, never a future date"),
  soreness: wordField("soreness", "Muscle soreness"),
  fatigue: wordField("fatigue", "Tiredness"),
  stress: wordField("stress", "Stress"),
  mood: wordField("mood", "Mood"),
  motivation: wordField("motivation", "Motivation to train"),
  injury: wordField("injury", "Injury niggles"),
  comments: z.string().optional().describe(`A short note for the private wellness comments (up to ${MAX_NEW_COMMENT} characters). It is APPENDED as a new line prefixed [Claude <d Mon>]; existing text is never replaced`),
  include_raw: z.boolean().optional().describe("Also return today's raw stored subjective numbers (raw_today), for calibration. Default true on a dry run, false on a real write"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be written, write nothing. Pass false to really write"),
};

type Args = { date: string; comments?: string; include_raw?: boolean; dry_run?: boolean } & Partial<Record<SubjectiveField, string>>;

const validDate = (d: string) => DATE.test(d) && shiftDate(d, 0) === d;
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const textOrNull = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

// The subjective numbers and comments of a record, as stored (null = not set).
function subjectiveView(rec: any): Record<string, number | string | null> {
  const out: Record<string, number | string | null> = {};
  for (const f of SUBJECTIVE_FIELDS) out[f] = numOrNull(rec?.[f]);
  out.comments = textOrNull(rec?.comments);
  return out;
}
// The same, with a word next to each number the table knows.
function withWords(view: Record<string, unknown>, only?: string[]) {
  const out: Record<string, unknown> = {};
  for (const f of only ?? Object.keys(view)) {
    const v = view[f];
    const w = (SUBJECTIVE_FIELDS as readonly string[]).includes(f) && v !== null ? numberToWord(f as SubjectiveField, v) : undefined;
    out[f] = w ? { number: v, word: w } : v;
  }
  return out;
}

// "[Claude 2 Dec]" from a YYYY-MM-DD date (the day the entry is written, Europe/London).
export const commentPrefix = (today: string) => `[Claude ${Number(today.slice(8, 10))} ${MONTHS[Number(today.slice(5, 7)) - 1]}]`;

async function readDay(env: WriteEnv, date: string, fetchFn?: FetchFn): Promise<any> {
  try { return await getWellnessDay(env, date, fetchFn); } catch {
    throw new Error(`Could not read the wellness record for ${date} from intervals.icu, so nothing was written.`);
  }
}

export async function setWellnessNotesTool(env: WriteEnv, args: Args, fetchFn?: FetchFn, now: Date = new Date()) {
  const dryRun = args.dry_run !== false;
  const today = todayFor(env, now);
  const date = String(args.date ?? "");
  if (!validDate(date)) throw new WriteRefused("Refused: date must be a real day written YYYY-MM-DD.");
  if (date > today) throw new WriteRefused(`Refused: ${date} is in the future (today is ${today}). Only today or up to ${MAX_BACK_DAYS} days back can be written.`);
  if (date < shiftDate(today, -MAX_BACK_DAYS)) throw new WriteRefused(`Refused: ${date} is more than ${MAX_BACK_DAYS} days back (today is ${today}). Only the last ${MAX_BACK_DAYS} days can be written.`);

  // Words -> numbers (the one table in wellnessscale.ts). An unknown word is refused with the list of allowed words.
  const wanted: Partial<Record<SubjectiveField, number>> = {};
  for (const f of SUBJECTIVE_FIELDS) {
    const word = args[f];
    if (word === undefined) continue;
    const n = typeof word === "string" ? wordToNumber(f, word) : undefined;
    if (n === undefined) throw new WriteRefused(`Refused: "${word}" is not a ${f} word. Use one of: ${wordsFor(f).join(", ")}.`);
    wanted[f] = n;
  }
  const newText = args.comments === undefined ? undefined : args.comments.replace(/\s+/g, " ").trim();
  if (args.comments !== undefined && (newText === "" || newText!.length > MAX_NEW_COMMENT)) {
    throw new WriteRefused(`Refused: comments must be 1 to ${MAX_NEW_COMMENT} characters.`);
  }
  if (Object.keys(wanted).length === 0 && newText === undefined) throw new WriteRefused("Refused: give at least one of soreness, fatigue, stress, mood, motivation, injury or comments.");

  // Read the day first: the previous values, and the comments text we must append to.
  const record = await readDay(env, date, fetchFn);
  const current = subjectiveView(record);

  const body: Record<string, unknown> = {};
  const unchanged: string[] = [];
  for (const f of SUBJECTIVE_FIELDS) {
    if (wanted[f] === undefined) continue;
    if (wanted[f] === current[f]) unchanged.push(f); else body[f] = wanted[f];
  }
  let addedLine: string | undefined;
  if (newText !== undefined) {
    const line = `${commentPrefix(today)} ${newText}`;
    const existing = (current.comments as string | null) ?? "";
    if (existing.split("\n").at(-1)?.trim() === line) unchanged.push("comments"); // the same line again: skip, no duplicate
    else { addedLine = line; body.comments = existing === "" ? line : `${existing.replace(/\s+$/, "")}\n${line}`; }
  }

  const changed = Object.keys(body);
  const previous = Object.fromEntries(changed.map((f) => [f, current[f]]));
  const base: Record<string, unknown> = { date, previous, previous_words: withWords(current, changed), unchanged_fields: unchanged, undoable: true };
  // Calibration help: today's raw stored numbers (reuses the record already read when the date is today).
  const wantRaw = args.include_raw ?? dryRun;
  if (wantRaw) {
    try {
      const todayRec = date === today ? record : await getWellnessDay(env, today, fetchFn);
      base.raw_today = { date: today, ...subjectiveView(todayRec) };
      base.scale_assumed = { UNCONFIRMED: true, words: WELLNESS_WORDS };
    } catch { base.raw_today_unavailable = true; }
  }
  if (changed.length === 0) {
    return asResult({ ...base, dry_run: dryRun, nothing_to_change: true, no_change: true, summary: `Wellness ${date}: the values already match (nothing written)` });
  }
  const req: WriteRequest = { method: "PUT", path: `athlete/${env.INTERVALS_ATHLETE_ID}/wellness/${date}`, body };
  const { path } = checkWrite(env, req); // the same checks a real write must pass (throws on any device field)

  const parts = SUBJECTIVE_FIELDS.filter((f) => f in body).map((f) => `${f}: ${numberToWord(f, body[f]) ?? body[f]}`);
  if (addedLine) parts.push("comment added");
  const when = date === today ? "" : ` for ${date}`;
  const said = `Logged ${parts.join(", ")}${when}`;
  const newView = { ...body, ...(addedLine ? { comments: body.comments } : {}) };
  const answer = { ...base, new: newView, new_words: withWords(newView, changed), sent: body, ...(addedLine ? { added_comment: addedLine } : {}) };
  if (dryRun) return asResult({ ...answer, dry_run: true, request: describeRequest(req, path), summary: `${said} (dry run, nothing written; can be undone)` });

  const entry: UndoEntry = {
    tool: "set_wellness_notes", time: now.toISOString(), group: "wellness", endpoint: { method: "PUT", path },
    previous, new: body, before_record: subjectiveView(record), undoable: true,
  };
  await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the wellness update");
  // Read back: did the values stick?
  const notApplied: string[] = [];
  let verified = true;
  try {
    const after = subjectiveView(await getWellnessDay(env, date, fetchFn));
    for (const f of changed) if (after[f] !== body[f]) notApplied.push(f);
  } catch { verified = false; }
  return asResult({
    ...answer, dry_run: false, not_applied: notApplied, ...(verified ? {} : { verification_failed: true }),
    summary: `${said} (can be undone${notApplied.length ? `; CHECK: ${notApplied.join(", ")} did not stick` : ""})`,
  });
}

// ---------------------------------------------------------------------------------------------
// UNDO of set_wellness_notes (called by undo_last_write). Puts back the previous value of each field that write changed.
// For comments it restores the EXACT previous text. It REFUSES if any of those fields (comments included) is no longer
// what the write left, because that means it was changed again since and undo would overwrite it.
// ---------------------------------------------------------------------------------------------
export async function undoWellness(env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date()) {
  const m = /^athlete\/[^/]+\/wellness\/(\d{4}-\d{2}-\d{2})$/.exec(entry.endpoint.path);
  if (!m || !entry.previous || !entry.new) throw new WriteRefused("Undo of this write is not possible: its log record is incomplete.");
  const date = m[1];
  let record: any;
  try { record = await getWellnessDay(env, date, fetchFn); } catch { throw new Error("Could not read the wellness record from intervals.icu, so nothing was changed."); }
  const now_ = subjectiveView(record);

  const fields = Object.keys(entry.new);
  const drifted = fields.filter((f) => now_[f] !== (entry.new as any)[f]);
  if (drifted.length > 0) {
    throw new WriteRefused(
      `Refused: ${drifted.join(", ")} was changed again since (${date}), so undo would overwrite that. Fix it by hand in intervals.icu.`,
    );
  }
  const body: Record<string, unknown> = {};
  for (const f of fields) body[f] = (entry.previous as any)[f] ?? null; // null = it was not set before
  const req: WriteRequest = { method: "PUT", path: entry.endpoint.path, body };
  const { path } = checkWrite(env, req);
  const base = { undoing: { tool: entry.tool, time: entry.time }, date, restored: body };
  const line = `Undo wellness ${date}: restored ${fields.join(", ")}`;
  if (dryRun) return { markUndone: false, data: { ...base, request: describeRequest(req, path), dry_run: true, undoable: false, summary: `${line} (dry run, nothing written)` } };

  const log: UndoEntry = {
    tool: "undo_last_write", time: now.toISOString(), group: "wellness", endpoint: { method: "PUT", path },
    previous: Object.fromEntries(fields.map((f) => [f, now_[f]])), new: body, before_record: now_, undoable: false,
  };
  await logThenWrite(env, now, log, () => guardedWrite(env, req, fetchFn), "the undo");
  return { markUndone: true, data: { ...base, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
