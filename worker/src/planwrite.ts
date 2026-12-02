// WEEKLY TRAINING PLAN WRITES (issue #56, group "plan"): write_week_plan, update_planned_session, remove_planned_session
// and their undo. Every request goes through guardedWrite() in writes.ts, which enforces the endpoint list, the field list,
// the uid shape and the ownership fields. Nothing in this file talks to intervals.icu with a non-GET request directly.
//
// WHAT THE TOOLS DO
//   write_week_plan     (tier "confirm")  Writes the sessions of the CURRENT ISO week (Monday to Sunday, Europe/London) in ONE call:
//                       POST /api/v1/athlete/{id}/events/bulk?upsertOnUid=true&updatePlanApplied=false. The spec says the bulk endpoint
//                       supports upsertOnUid for a whole week (`upsert` matches external_id for OAuth apps only, so we do not use it).
//                       The first write of a week is shown as a dry run and the athlete says yes. If the week already has gman-
//                       sessions the same call is an update: sessions with a matching uid are changed, new ones are created, and
//                       sessions that are not in the request are LEFT ALONE (use remove_planned_session to drop one).
//   update_planned_session (tier "tell")  Changes ONE gman- session (move it to another day of this week, rename, change the text,
//                       length, indoor flag or sport): PUT /api/v1/athlete/{id}/events/{eventId}.
//   remove_planned_session (tier "tell")  Deletes ONE gman- session: DELETE /api/v1/athlete/{id}/events/{eventId} (never the range delete).
//   All three need the group "plan" to be switched on. It ships OFF.
//
// RULES
//   - Dates outside the current week are refused. The week is worked out from the clock, never from the request.
//   - uid = gman-<ISO week>-<day>-<slug> (e.g. gman-2026W49-thu-ftp-test), the same value in external_id, tag "g-man".
//   - Anchor session = category WORKOUT. Bonus or optional session = category NOTE. Descriptions are plain text: no Intervals
//     workout syntax and no structured workout_doc are written (those fields are not on the allowlist).
//   - Edit and delete only events whose uid starts "gman-" AND that carry the tag "g-man". Anything else is refused.
//   - Undo (undo_last_write) restores or deletes exactly what the last write changed, and refuses if it was changed again since.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Event / EventEx schemas; none seen in a live response yet)
//   - POST events/bulk takes a list of EventEx and returns a list of Event (in the same order, with numeric `id`). The query
//     parameters `upsertOnUid` and `updatePlanApplied` are both REQUIRED by the spec; we send true and false.
//   - Body fields we send: category, start_date_local, name, description, type, moving_time (seconds), indoor, uid, external_id, tags.
//   - UNCONFIRMED: whether an upsert or a PUT replaces the whole event or only the fields we send. A PUT sends the full allowed
//     record every time (so uid and the g-man tag can never be lost) and the answer is compared with the event before: any other
//     field that moved comes back as `unexpected_changes`. The full before-record is kept in the undo log.
//   - UNCONFIRMED: whether a PUT may change `uid` (a move to another day changes the day in the uid). If not, the answer shows an old
//     uid and `warnings` says so.
//   - UNCONFIRMED: whether a plain-text description on a WORKOUT is accepted without `push_errors`. The result lists push_errors
//     when the answer carries any. THE ONE-WORKOUT DEVICE-SYNC TEST (Zwift and Garmin) IS STILL TO DO before the group is switched on.
//   - A WORKOUT with no workout structure may not sync to Zwift or Garmin at all; that is what the test is for.
import { z } from "zod";
import { type FetchFn, intervalsGet, shiftDate } from "./intervals";
import { GMAN_PREFIX, GMAN_TAG, clearCalendarCache, isGmanOwned, slugify } from "./calendar";
import { findByUid, keepFields } from "./calendarwrite";
import { MAX_SESSIONS, currentWeek, dayOf, listWeekPlanEvents, ownedPlanEvents, parsePlanUid, planUid, weekMonday, type PlanWeek } from "./planweek";
import {
  PLAN_MAX_SECS, PLAN_MIN_SECS, PLAN_TYPES, PLAN_WRITE_FIELDS, WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, logThenWrite,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 1000;
const validDate = (d: string) => DATE.test(d) && shiftDate(d, 0) === d;
const keep = (e: any) => keepFields(e, PLAN_WRITE_FIELDS);
const dayLabel = (date: string) => `${dayOf(date)} ${date}`;
const BULK_QUERY = { upsertOnUid: true, updatePlanApplied: false } as const;
const eventPath = (env: WriteEnv, id: unknown) => `athlete/${env.INTERVALS_ATHLETE_ID}/events/${id}`;

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------
const sessionShape = z.object({
  date: z.string().describe("The day, YYYY-MM-DD. Must be inside the CURRENT ISO week (Monday to Sunday); anything else is refused"),
  kind: z.enum(["anchor", "bonus"]).describe("anchor = a session that must happen (written as a WORKOUT); bonus = optional (written as a NOTE)"),
  name: z.string().describe("Short title, e.g. \"FTP test\" (max 100 characters)"),
  slug: z.string().optional().describe("Optional short id for the uid (default: made from the name). Two sessions on one day need different slugs"),
  type: z.enum(PLAN_TYPES).optional().describe("Ride (outdoor), VirtualRide (Zwift), Run or WeightTraining. Required for an anchor"),
  duration_minutes: z.number().int().min(PLAN_MIN_SECS / 60).max(PLAN_MAX_SECS / 60).optional().describe("Planned length in minutes (anchors only)"),
  indoor: z.boolean().optional().describe("true for an indoor session (anchors only)"),
  description: z.string().optional().describe("Plain text, max 1000 characters. NOT Intervals workout syntax"),
});
type SessionIn = z.infer<typeof sessionShape>;

export const weekPlanInput = {
  week: z.string().optional().describe("The ISO week, e.g. 2026W49. Optional; if given it must be the CURRENT week or the call is refused"),
  sessions: z.array(sessionShape).min(1).max(MAX_SESSIONS).describe(`The week's sessions (1 to ${MAX_SESSIONS})`),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be written, write nothing. Pass false only after the athlete has said yes"),
};

export const updatePlannedInput = {
  uid: z.string().describe("The planned session's uid, e.g. gman-2026W49-thu-ftp-test (from get_weekly_summary planned.sessions or get_calendar). Must start gman-"),
  changes: z.object({
    date: z.string().optional().describe("Move it to this day (YYYY-MM-DD, inside the current week). The day in the uid changes with it"),
    name: z.string().optional(),
    description: z.string().optional().describe("Plain text, max 1000 characters"),
    type: z.enum(PLAN_TYPES).optional(),
    duration_minutes: z.number().int().min(PLAN_MIN_SECS / 60).max(PLAN_MAX_SECS / 60).optional().describe("WORKOUT only"),
    indoor: z.boolean().optional().describe("WORKOUT only"),
  }).describe("Only the fields to change"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show the change, write nothing. Pass false to really write"),
};

export const removePlannedInput = {
  uid: z.string().describe("The planned session's uid (must start gman-, current week)"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be removed, write nothing. Pass false to really remove"),
};

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------
function textField(v: string | undefined, label: string, max: number, required = false): string | undefined {
  const t = v?.trim();
  if (t === undefined || t === "") { if (required) throw new WriteRefused(`Refused: ${label} is needed.`); return undefined; }
  if (t.length > max) throw new WriteRefused(`Refused: ${label} is longer than ${max} characters.`);
  return t;
}

// "Is this date inside the current week?" The ONE place the week rule is applied.
function requireInWeek(date: string, week: PlanWeek, what: string) {
  if (!validDate(date)) throw new WriteRefused(`Refused: ${what} must be a real date written YYYY-MM-DD.`);
  if (date < week.monday || date > week.sunday) {
    throw new WriteRefused(`Refused: ${what} ${date} is outside the current week (${week.label}: ${week.monday} to ${week.sunday}). Only the current week can be planned.`);
  }
}

// The request body for one new session. Pure: no clock, no network.
export function buildSession(s: SessionIn, week: PlanWeek): Record<string, unknown> {
  requireInWeek(s.date, week, "the date");
  const name = textField(s.name, "name", MAX_NAME, true)!;
  const description = textField(s.description, "description", MAX_DESCRIPTION);
  const day = dayOf(s.date);
  const uid = planUid(week.label, day, slugify(s.slug?.trim() || name));
  const anchor = s.kind === "anchor";
  if (anchor && !s.type) throw new WriteRefused(`Refused: the anchor session "${name}" needs a type (Ride, VirtualRide, Run or WeightTraining).`);
  if (!anchor && (s.duration_minutes !== undefined || s.indoor !== undefined)) {
    throw new WriteRefused(`Refused: the bonus session "${name}" is a note and carries no duration or indoor flag (put it in the description).`);
  }
  return {
    category: anchor ? "WORKOUT" : "NOTE",
    start_date_local: `${s.date}T00:00:00`,
    name,
    ...(description ? { description } : {}),
    ...(s.type ? { type: s.type } : {}),
    ...(anchor && s.duration_minutes !== undefined ? { moving_time: s.duration_minutes * 60 } : {}),
    ...(anchor && s.indoor !== undefined ? { indoor: s.indoor } : {}),
    uid,
    external_id: uid,
    tags: [GMAN_TAG],
  };
}

// Field by field difference between what is stored and what we want to write (only fields present in `want`).
function diffFields(have: any, want: Record<string, unknown>): { field: string; from: unknown; to: unknown }[] {
  const out: { field: string; from: unknown; to: unknown }[] = [];
  for (const [f, to] of Object.entries(want)) {
    let from = have?.[f];
    if (f === "start_date_local" && typeof from === "string") from = from.slice(0, 19);
    if (f === "tags") {
      const mine = new Set(Array.isArray(from) ? from : []);
      if ((to as string[]).every((t) => mine.has(t))) continue;
    } else if (from === to) continue;
    out.push({ field: f, from: from ?? null, to });
  }
  return out;
}

// After a real PUT: any field we did NOT send that moved (the spec does not say whether a PUT is partial or full).
const SERVER_OWN = /^(icu_|ss_|updated$|push_errors$|carbs_|joules)/;
function unexpectedMoves(before: any, after: any, sent: Record<string, unknown>) {
  if (!after || typeof after !== "object") return [];
  const out: { field: string; before: unknown; after: unknown }[] = [];
  for (const f of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    if (f in sent || SERVER_OWN.test(f) || (f === "workout_doc" && "description" in sent)) continue;
    if (JSON.stringify(before?.[f] ?? null) !== JSON.stringify(after[f] ?? null)) out.push({ field: f, before: before?.[f] ?? null, after: after[f] ?? null });
  }
  return out;
}

const pushErrorsOf = (events: any[]) =>
  events.filter((e) => Array.isArray(e?.push_errors) && e.push_errors.length > 0).map((e) => ({ uid: e.uid, push_errors: e.push_errors }));

// Find ONE planned session by uid: refuses a uid that is not ours, not in this week, or not found. Returns the stored event.
async function findOwnedPlanned(env: WriteEnv, uid: string, week: PlanWeek, fetchFn?: FetchFn) {
  if (!uid.startsWith(GMAN_PREFIX)) throw new WriteRefused(`Refused: ${uid || "(empty)"} does not start with ${GMAN_PREFIX}, so it is not ours to change.`);
  const parsed = parsePlanUid(uid);
  if (!parsed) throw new WriteRefused(`Refused: ${uid} is not a planned-session uid (expected gman-<ISO week>-<day>-<slug>).`);
  if (parsed.week !== week.label) throw new WriteRefused(`Refused: ${uid} belongs to ${parsed.week}, not the current week ${week.label}.`);
  let event: any;
  try { event = await findByUid(env, uid, parsed.date, fetchFn); } catch {
    throw new Error("Could not read the calendar from intervals.icu, so nothing was changed.");
  }
  if (!event) throw new WriteRefused(`Refused: no planned session with uid ${uid} on ${parsed.date}. Check get_weekly_summary for the current uids.`);
  if (!isGmanOwned(event)) throw new WriteRefused(`Refused: the event ${uid} is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  if (event.category !== "WORKOUT" && event.category !== "NOTE") throw new WriteRefused(`Refused: ${uid} is not a planned session (category ${event.category}).`);
  if (!Number.isInteger(event.id)) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be changed.");
  return event;
}

// ---------------------------------------------------------------------------------------------
// write_week_plan
// ---------------------------------------------------------------------------------------------
export async function writeWeekPlanTool(
  env: WriteEnv,
  args: { week?: string; sessions: SessionIn[]; dry_run?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false; // anything but an explicit false is a dry run
  const week = currentWeek(env, now);
  if (args.week !== undefined && weekMonday(args.week) !== week.monday) {
    throw new WriteRefused(`Refused: only the current week (${week.label}) can be planned, not ${args.week}. Nothing was written.`);
  }
  if (!Array.isArray(args.sessions) || args.sessions.length < 1 || args.sessions.length > MAX_SESSIONS) {
    throw new WriteRefused(`Refused: give 1 to ${MAX_SESSIONS} sessions. Nothing was written.`);
  }
  const wanted = args.sessions.map((s) => buildSession(s, week));
  const uids = wanted.map((b) => b.uid as string);
  if (new Set(uids).size !== uids.length) throw new WriteRefused("Refused: two sessions have the same uid (same day and slug). Give one a different slug.");

  // What is already on the calendar this week? (If this read fails nothing is written: no undo copy could be kept.)
  let events: any[];
  try { events = await listWeekPlanEvents(env, week, fetchFn); } catch {
    throw new Error("Could not read this week's calendar from intervals.icu, so nothing was written (no undo copy could be kept).");
  }
  const byUid = new Map(events.map((e) => [e.uid as string, e]));
  for (const uid of uids) {
    const e = byUid.get(uid);
    if (e && !isGmanOwned(e)) throw new WriteRefused(`Refused: an event with uid ${uid} exists but is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  }
  const owned = ownedPlanEvents(events);

  const toSend: Record<string, unknown>[] = [];
  const creates: Record<string, unknown>[] = [];
  const updates: { uid: string; changes: ReturnType<typeof diffFields>; previous_version: Record<string, unknown> }[] = [];
  const unchanged: string[] = [];
  const previousList: { uid: string; existed: boolean; version: Record<string, unknown> | null }[] = [];
  for (const body of wanted) {
    const have = byUid.get(body.uid as string);
    if (!have) { toSend.push(body); creates.push(body); previousList.push({ uid: body.uid as string, existed: false, version: null }); continue; }
    const changes = diffFields(have, body);
    if (changes.length === 0) { unchanged.push(body.uid as string); continue; }
    // keep tags the athlete added by hand, and make sure ours is there
    const merged = { ...body, tags: [...new Set([...(Array.isArray(have.tags) ? have.tags : []), GMAN_TAG])] };
    toSend.push(merged);
    updates.push({ uid: body.uid as string, changes, previous_version: keep(have) });
    previousList.push({ uid: body.uid as string, existed: true, version: keep(have) });
  }
  const left = owned.filter((e) => !uids.includes(e.uid)).map((e) => ({ uid: e.uid, name: e.name, date: String(e.start_date_local).slice(0, 10) }));
  const isUpdate = owned.length > 0;
  const base = {
    week: week.label, week_start: week.monday, week_end: week.sunday,
    tier: "confirm", first_write_of_week: !isUpdate, is_update: isUpdate,
    will_create: creates.map((b) => ({ uid: b.uid, date: String(b.start_date_local).slice(0, 10), category: b.category, name: b.name, type: b.type, moving_time: b.moving_time, indoor: b.indoor, description: b.description })),
    will_update: updates, unchanged, left_untouched: left,
    ...(left.length ? { note: "Sessions already planned this week but not in this request are left as they are. Use remove_planned_session to drop one." } : {}),
  };
  if (toSend.length === 0) {
    return asResult({ ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: `Week ${week.label}: every session is already on the calendar as asked (nothing to write)` });
  }
  const req: WriteRequest = { method: "POST", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events/bulk`, query: BULK_QUERY, body: toSend };
  const { path } = checkWrite(env, req); // the same checks a real write must pass (also proves the group is on)
  const line = `Week ${week.label}: ${isUpdate ? "update" : "plan"}, ${creates.length} to add, ${updates.length} to change${unchanged.length ? `, ${unchanged.length} already as asked` : ""}`;

  if (dryRun) {
    return asResult({ ...base, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });
  }
  if (!env.OAUTH_KV) throw new WriteRefused("refused: the undo log (KV) is not available, so nothing was written");
  const entry: UndoEntry = {
    tool: "write_week_plan", time: now.toISOString(), group: "plan",
    endpoint: { method: "POST", path, query: { ...BULK_QUERY } },
    previous: { week: week.label, sessions: previousList }, new: { week: week.label, sessions: toSend }, before_record: null, undoable: true,
  };
  const saved = await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the weekly plan");
  await clearCalendarCache(env); // so get_calendar shows the new notes at once
  const list: any[] = Array.isArray(saved) ? saved : [];
  const warnings = list.length === toSend.length ? [] : [`intervals.icu answered with ${list.length} event(s) for ${toSend.length} sent: check the calendar.`];
  const push_errors = pushErrorsOf(list);
  return asResult({
    ...base, dry_run: false, undoable: true, event_ids: list.map((e) => ({ uid: e?.uid, id: e?.id })),
    ...(push_errors.length ? { push_errors } : {}), ...(warnings.length ? { warnings } : {}),
    summary: `${line} (written, can be undone)`,
  });
}

// ---------------------------------------------------------------------------------------------
// update_planned_session
// ---------------------------------------------------------------------------------------------
export async function updatePlannedSessionTool(
  env: WriteEnv,
  args: { uid: string; changes: { date?: string; name?: string; description?: string; type?: (typeof PLAN_TYPES)[number]; duration_minutes?: number; indoor?: boolean }; dry_run?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false;
  const week = currentWeek(env, now);
  const uid = String(args.uid ?? "").trim();
  const existing = await findOwnedPlanned(env, uid, week, fetchFn);
  const c = args.changes ?? {};
  const isNote = existing.category === "NOTE";
  if (isNote && (c.duration_minutes !== undefined || c.indoor !== undefined)) throw new WriteRefused("Refused: a bonus session is a note and carries no duration or indoor flag.");

  const want: Record<string, unknown> = {};
  if (c.name !== undefined) want.name = textField(c.name, "name", MAX_NAME, true);
  if (c.description !== undefined) want.description = textField(c.description, "description", MAX_DESCRIPTION) ?? "";
  if (c.type !== undefined) want.type = c.type;
  if (c.duration_minutes !== undefined) want.moving_time = c.duration_minutes * 60;
  if (c.indoor !== undefined) want.indoor = c.indoor;
  const oldDate = String(existing.start_date_local).slice(0, 10);
  let newUid = uid;
  if (c.date !== undefined) {
    requireInWeek(c.date, week, "the new date");
    if (c.date !== oldDate) {
      const slug = parsePlanUid(uid)!.slug;
      newUid = planUid(week.label, dayOf(c.date), slug);
      let clash: any;
      try { clash = await findByUid(env, newUid, c.date, fetchFn); } catch { throw new Error("Could not read the calendar from intervals.icu, so nothing was changed."); }
      if (clash) throw new WriteRefused(`Refused: ${newUid} already exists on ${c.date}. Give the session a different day or remove the other one first.`);
      want.start_date_local = `${c.date}T${String(existing.start_date_local).slice(11, 19) || "00:00:00"}`;
      want.uid = newUid;
      want.external_id = newUid;
    }
  }
  const changes = diffFields(existing, want);
  const before = keep(existing);
  const base = { uid, new_uid: newUid, tier: "tell", before };
  if (changes.length === 0) return asResult({ ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: `${uid}: no change needed (nothing written)` });

  // The whole allowed record goes in every time, so uid and the g-man tag can never be lost, whatever a PUT does with missing fields.
  const body: Record<string, unknown> = { ...before, ...want, tags: [...new Set([...(Array.isArray(existing.tags) ? existing.tags : []), GMAN_TAG])] };
  const req: WriteRequest = { method: "PUT", path: eventPath(env, existing.id), body };
  const { path } = checkWrite(env, req);
  const moved = c.date !== undefined && c.date !== oldDate;
  const line = `${moved ? `Moved ${uid} to ${dayLabel(c.date!)}` : `Changed ${uid}`}${changes.filter((x) => x.field !== "start_date_local" && x.field !== "uid" && x.field !== "external_id").length ? `: ${changes.filter((x) => !["start_date_local", "uid", "external_id"].includes(x.field)).map((x) => x.field).join(", ")}` : ""}`;
  const answer = { ...base, after: keep(body), changes };
  if (dryRun) return asResult({ ...answer, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });

  const entry: UndoEntry = {
    tool: "update_planned_session", time: now.toISOString(), group: "plan",
    endpoint: { method: "PUT", path }, previous: before, new: body, before_record: existing, undoable: true,
  };
  const saved: any = await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the change");
  await clearCalendarCache(env);
  const warnings: string[] = [];
  if (saved && typeof saved === "object" && typeof saved.uid === "string" && saved.uid !== body.uid) warnings.push(`intervals.icu kept the uid ${saved.uid} (asked for ${String(body.uid)}): the day in the uid no longer matches the date.`);
  const unexpected = unexpectedMoves(existing, saved, body);
  const push_errors = pushErrorsOf(saved ? [saved] : []);
  return asResult({
    ...answer, dry_run: false, undoable: true, unexpected_changes: unexpected,
    ...(push_errors.length ? { push_errors } : {}), ...(warnings.length ? { warnings } : {}),
    summary: `${line} (written${unexpected.length ? `; CHECK: ${unexpected.length} unexpected change(s)` : ""}, can be undone)`,
  });
}

// ---------------------------------------------------------------------------------------------
// remove_planned_session
// ---------------------------------------------------------------------------------------------
export async function removePlannedSessionTool(env: WriteEnv, args: { uid: string; dry_run?: boolean }, fetchFn?: FetchFn, now: Date = new Date()) {
  const dryRun = args.dry_run !== false;
  const week = currentWeek(env, now);
  const uid = String(args.uid ?? "").trim();
  const existing = await findOwnedPlanned(env, uid, week, fetchFn);
  const req: WriteRequest = { method: "DELETE", path: eventPath(env, existing.id), group: "plan" };
  const { path } = checkWrite(env, req);
  const line = `Removed ${uid} (${existing.name ?? "unnamed"}, ${dayLabel(String(existing.start_date_local).slice(0, 10))})`;
  const base = { uid, tier: "tell", removing: keep(existing) };
  if (dryRun) return asResult({ ...base, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });
  const entry: UndoEntry = {
    tool: "remove_planned_session", time: now.toISOString(), group: "plan",
    endpoint: { method: "DELETE", path }, previous: keep(existing), new: { uid, removed: true }, before_record: existing, undoable: true,
  };
  await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the removal");
  await clearCalendarCache(env);
  return asResult({ ...base, dry_run: false, undoable: true, summary: `${line} (written, can be undone)` });
}

// ---------------------------------------------------------------------------------------------
// UNDO of the three plan tools (called by undo_last_write in writetools.ts). Restores or deletes exactly what the write changed:
//   write_week_plan        new sessions are deleted (one DELETE each); changed ones are put back with ONE bulk upsert
//   update_planned_session the previous record is put back with a PUT
//   remove_planned_session the session is created again with a bulk upsert of one
// Every event is re-read first: it must carry uid gman- AND tag g-man, and must still look as the write left it.
// ---------------------------------------------------------------------------------------------
const DRIFT_FIELDS = ["name", "description", "category", "type", "moving_time", "indoor"] as const;

function drifted(current: any, written: Record<string, unknown>): string[] {
  const out: string[] = DRIFT_FIELDS.filter((f) => f in written && (current?.[f] ?? undefined) !== (written[f] ?? undefined));
  if (typeof written.start_date_local === "string" && String(current?.start_date_local ?? "").slice(0, 10) !== written.start_date_local.slice(0, 10)) out.push("start_date_local");
  return out;
}

// All plan events (any owner) between two dates, to look sessions up by uid.
async function readRange(env: WriteEnv, oldest: string, newest: string, fetchFn?: FetchFn): Promise<Map<string, any>> {
  let list: any;
  try { list = await intervalsGet(env, `events?oldest=${oldest}&newest=${newest}&category=WORKOUT,NOTE`, fetchFn); } catch {
    throw new Error("Could not read the calendar from intervals.icu, so nothing was changed.");
  }
  if (!Array.isArray(list)) throw new Error("Could not read the calendar from intervals.icu, so nothing was changed.");
  return new Map(list.filter((e: any) => typeof e?.uid === "string").map((e: any) => [e.uid as string, e]));
}

function requireOwned(current: any, uid: string) {
  if (!isGmanOwned(current)) throw new WriteRefused(`Refused: the event ${uid} is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  if (!Number.isInteger(current.id)) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be changed.");
}

export async function undoPlan(env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date()) {
  if (!env.OAUTH_KV) throw new WriteRefused("The undo log (KV) is not available.");
  const base = { undoing: { tool: entry.tool, time: entry.time } };
  const incomplete = () => new WriteRefused("Undo of this plan write is not possible: its log record is incomplete.");
  const requests: WriteRequest[] = [];
  let line: string;
  const gone: string[] = [];

  if (entry.tool === "write_week_plan") {
    const written = (entry.new as any).sessions as Record<string, unknown>[] | undefined;
    const prev = (entry.previous as any).sessions as { uid: string; existed: boolean; version: Record<string, unknown> | null }[] | undefined;
    if (!Array.isArray(written) || !Array.isArray(prev) || written.length === 0) throw incomplete();
    const dates = written.map((b) => String(b.start_date_local).slice(0, 10)).sort();
    const current = await readRange(env, dates[0], dates[dates.length - 1], fetchFn);
    const restore: Record<string, unknown>[] = [];
    for (const w of written) {
      const uid = String(w.uid), p = prev.find((x) => x.uid === uid);
      if (!parsePlanUid(uid) || !p) throw incomplete();
      const cur = current.get(uid);
      if (!cur) { gone.push(uid); continue; }
      requireOwned(cur, uid);
      const d = drifted(cur, w);
      if (d.length) throw new WriteRefused(`Refused: ${uid} was changed again since (${d.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
      if (p.existed && p.version) restore.push(p.version);
      else requests.push({ method: "DELETE", path: eventPath(env, cur.id), group: "plan" });
    }
    if (restore.length) requests.unshift({ method: "POST", path: entry.endpoint.path, query: { ...BULK_QUERY }, body: restore }); // restores first, deletes after
    line = `Undo: ${requests.filter((r) => r.method === "DELETE").length} planned session(s) removed, ${restore.length} put back as before`;
  } else if (entry.tool === "update_planned_session") {
    const written = entry.new as Record<string, unknown>;
    const uid = String(written.uid ?? "");
    const date = String(written.start_date_local ?? "").slice(0, 10);
    if (!parsePlanUid(uid) || !DATE.test(date)) throw incomplete();
    const cur = (await readRange(env, date, date, fetchFn)).get(uid);
    if (!cur) return { markUndone: false, data: { ...base, uid, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: `The session ${uid} is not on the calendar any more (nothing to undo).` } };
    requireOwned(cur, uid);
    const d = drifted(cur, written);
    if (d.length) throw new WriteRefused(`Refused: ${uid} was changed again since (${d.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
    requests.push({ method: "PUT", path: eventPath(env, cur.id), body: entry.previous });
    line = `Undo: put ${String(entry.previous.uid ?? uid)} back as it was`;
  } else {
    const prev = entry.previous;
    const uid = String(prev.uid ?? ""), date = String(prev.start_date_local ?? "").slice(0, 10);
    if (!parsePlanUid(uid) || !DATE.test(date)) throw incomplete();
    if ((await readRange(env, date, date, fetchFn)).has(uid)) {
      return { markUndone: !dryRun, data: { ...base, uid, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: `The session ${uid} is already back on the calendar (nothing to restore).` } };
    }
    requests.push({ method: "POST", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events/bulk`, query: { ...BULK_QUERY }, body: [prev] });
    line = `Undo: put the removed session ${uid} back`;
  }

  const described = requests.map((r) => describeRequest(r, checkWrite(env, r).path)); // every request passes the guard before anything is sent
  const answer = { ...base, ...(gone.length ? { already_gone: gone } : {}), requests: described };
  if (requests.length === 0) {
    return { markUndone: !dryRun, data: { ...answer, dry_run: dryRun, undoable: false, nothing_to_change: true, summary: "Every session of that write is already gone from the calendar (nothing to undo)." } };
  }
  if (dryRun) return { markUndone: false, data: { ...answer, dry_run: true, undoable: false, summary: `${line} (dry run, nothing written)` } };

  const log: UndoEntry = {
    tool: "undo_last_write", time: now.toISOString(), group: "plan",
    endpoint: { method: requests[0].method, path: entry.endpoint.path, query: requests[0].query },
    previous: { requests: described }, new: {}, before_record: null, undoable: false,
  };
  // Several requests, one after the other. If a later one fails the earlier ones stay done: say so, and undo can simply be run again
  // (sessions already removed are skipped, and the original log entry is not marked undone).
  await logThenWrite(env, now, log, async () => {
    let done = 0;
    for (const r of requests) {
      try { await guardedWrite(env, r, fetchFn); } catch (err) {
        if (done === 0) throw err;
        throw new Error(`Undo is only partly done (${done} of ${requests.length} steps). Run undo_last_write again to finish: steps already done are skipped.`);
      }
      done++;
    }
  }, "the undo");
  await clearCalendarCache(env);
  return { markUndone: true, data: { ...answer, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
