// WEEKLY TRAINING PLAN WRITES (issue #56, group "plan"): write_week_plan, update_planned_session, remove_planned_session
// and their undo. Every request goes through guardedWrite() in writes.ts, which enforces the endpoint list, the field list,
// the key shape and the ownership fields. Nothing in this file talks to intervals.icu with a non-GET request directly.
//
// IDENTITY (corrected 2 Dec 2026 after the first live calendar write): a planned session is identified by its KEY, sent as
// external_id (gman-<ISO week>-<day>-<slug>, e.g. gman-2026W49-thu-ftp-test), plus the tag "g-man". Intervals REPLACES any uid we
// send with its own UUID, so uid is opaque: never sent, never relied on. Because upsertOnUid therefore never matches, we do our
// OWN upsert: look the sessions up by external_id, create the new ones in one bulk POST (upsertOnUid=false) and change existing
// ones with a PUT by id.
//
// WHAT THE TOOLS DO
//   write_week_plan     (tier "confirm")  Writes the sessions of the CURRENT ISO week (Monday to Sunday, Europe/London):
//                       NEW sessions in ONE call: POST /api/v1/athlete/{id}/events/bulk?upsertOnUid=false&updatePlanApplied=false (no uid in
//                       any body; both query values are REQUIRED by the spec), CHANGED sessions one PUT /api/v1/athlete/{id}/events/{eventId}
//                       each. Sessions are matched on external_id. The first write of a week is shown as a dry run and the athlete says
//                       yes. If the week already has gman- sessions the same call is an update; sessions that are not in the request
//                       are LEFT ALONE (use remove_planned_session to drop one).
//   update_planned_session (tier "tell")  Changes ONE gman- session, named by its `key` (move it to another day of this week, rename,
//                       change the text, length, indoor flag or sport): PUT /api/v1/athlete/{id}/events/{eventId}. A move changes the day
//                       in the key: the PUT carries the new external_id and the answer is checked to have kept it.
//   remove_planned_session (tier "tell")  Deletes ONE gman- session by `key`: DELETE /api/v1/athlete/{id}/events/{eventId} (never the range delete).
//   All three need the group "plan" to be switched on. Enable it through WRITE_GROUPS.
//   The undo log is written BEFORE the write, so it cannot hold the ids Intervals hands back. After a successful write the same log entry
//   is updated with `result_ids` (the event id of every session written). Undo uses those ids (GET events/{eventId}); an entry without them
//   is found again by external_id on the session's day.
//
// RULES
//   - Dates outside the current week are refused. The week is worked out from the clock, never from the request.
//   - key = gman-<ISO week>-<day>-<slug> (e.g. gman-2026W49-thu-ftp-test), sent as external_id, plus tag "g-man". A body with a `uid` is refused.
//   - Anchor session = category WORKOUT. Bonus or optional session = category NOTE. The athlete's description is plain text: a line that
//     looks like Intervals workout syntax is refused. A WORKOUT may carry structured `steps` (#76): the Worker renders them into Intervals'
//     step syntax BELOW the plain text (see workoutsteps.ts), and moving_time is computed from them. A NOTE with steps is refused.
//     workout_doc and file_contents are never written (not on the allowlist); Intervals builds workout_doc from the description.
//   - Edit and delete only events whose external_id starts "gman-" AND that carry the tag "g-man". Anything else is refused.
//   - Undo (undo_last_write) restores or deletes exactly what the last write changed, and refuses if it was changed again since.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Event / EventEx schemas)
//   - CONFIRMED (live, 2 Dec 2026, on a calendar NOTE): Intervals replaces a non-UUID uid with its own
//     UUID; external_id and tags are kept; a single-day event gets end_date_local = start + 1 day.
//   - POST events/bulk takes a list of EventEx and returns a list of Event (in the same order, with numeric `id`). The query
//     parameters `upsertOnUid` and `updatePlanApplied` are both REQUIRED by the spec; we send false and false.
//   - Body fields we send: category, start_date_local, name, description, type, moving_time (seconds), indoor, external_id, tags. NEVER uid.
//   - GET events/{eventId} returns one event; 404 means gone, any other error is an error (never read as "gone").
//   - KEPT UNCONFIRMED (the spec does not say; needs a live write to see): whether a PUT replaces the whole event or only the fields we send. A PUT sends the full allowed
//     record every time (so external_id and the g-man tag can never be lost) and the answer is compared with the event before: any other
//     field that moved comes back as `unexpected_changes`. The full before-record is kept in the undo log.
//   - KEPT UNCONFIRMED (the spec does not say; needs a live write): whether a PUT may change `external_id` (a move to another day changes the day in the key). If not, the answer shows an
//     old key and `warnings` says so.
//   - CONFIRMED live (2 Dec 2026): a description made of step lines (`- 10m 55%`, `- 30m 65%`, `- 5m 50%`) is parsed into a structured
//     workout and reaches BOTH Zwift and Garmin when upload is switched on in Intervals > Connections. A plain-text description does NOT
//     reach either. So a WORKOUT without steps is calendar-only (the result says so in `calendar_only`).
//   - KEPT UNCONFIRMED (only `- Nm P%` is proven; needs a live write of a test workout): the ramp `- 10m ramp 50-75%`, cadence `- 5m 65% 90rpm`, label `- Warmup 10m 55%`, seconds
//     `- 90s 120%` (used for half minutes) and the `3x` repeat block. All are listed in workoutsteps.ts. If Intervals does not parse
//     them, the read-back says `structured: false` and the summary warns.
//   - READ-BACK: `structured` = the answer's `workout_doc` is present and has steps. `sessions_structured` lists it per session. A session
//     sent with steps that comes back unstructured is warned about. `push_errors` is still reported.
//   - KEPT UNCONFIRMED (push_errors is a spec field of Event, but no live answer has shown its content): whether a plain-text description on a WORKOUT is accepted without `push_errors`. The result lists push_errors
//     when the answer carries any.
import { z } from "zod";
import { type FetchFn, IntervalsError, intervalsGet, shiftDate } from "./intervals";
import { GMAN_PREFIX, GMAN_TAG, isGmanOwned, slugify } from "./calendar";
import { diffFields, findByKey, getEventById, keepFields } from "./calendarwrite";
import { composeDescription, descriptionProblem, freeTextProblem, isStructured, parseSteps, renderSteps, splitDescription, stepsSchema, totalSeconds } from "./workoutsteps";
import { MAX_SESSIONS, currentWeek, dayOf, listWeekPlanEvents, ownedPlanEvents, parsePlanKey, planKey, weekMonday, type PlanWeek } from "./planweek";
import {
  PLAN_MAX_SECS, PLAN_MIN_SECS, PLAN_TYPES, PLAN_WRITE_FIELDS, WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, logThenWrite, PartialUndo, undoLogOf,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 1000;
const validDate = (d: string) => DATE.test(d) && shiftDate(d, 0) === d;
const keep = (e: any) => keepFields(e, PLAN_WRITE_FIELDS);
const dayLabel = (date: string) => `${dayOf(date)} ${date}`;
const BULK_QUERY = { upsertOnUid: false, updatePlanApplied: false } as const;
const eventPath = (env: WriteEnv, id: unknown) => `athlete/${env.INTERVALS_ATHLETE_ID}/events/${id}`;
const bulkPath = (env: WriteEnv) => `athlete/${env.INTERVALS_ATHLETE_ID}/events/bulk`;
const asId = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
const keyOf = (e: any): string => String(e?.external_id ?? e?.uid ?? ""); // older log records hold the key under uid too
const READ_FAILED = "Could not read the calendar from intervals.icu, so nothing was changed.";

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------
const STEPS_HELP = "WORKOUT only. The structure as DATA, never syntax: a list of steps {minutes (1-240, whole or .5), pct_ftp (40-150), pct_ftp_to? (a ramp end), cadence? (50-130 rpm), label? (plain words, max 40)} or repeats {repeat (2-20), steps: [step...] (1-10, no nested repeats)}. At most 20 items and 360 minutes in total. " +
  "The Worker writes the Intervals text and sets the session length from the steps. Give steps for any session meant for Zwift or Garmin; without them the session is calendar-only";
const sessionShape = z.object({
  date: z.string().describe("The day, YYYY-MM-DD. Must be inside the CURRENT ISO week (Monday to Sunday); anything else is refused"),
  kind: z.enum(["anchor", "bonus"]).describe("anchor = a session that must happen (written as a WORKOUT); bonus = optional (written as a NOTE)"),
  name: z.string().describe("Short title, e.g. \"FTP test\" (max 100 characters)"),
  slug: z.string().optional().describe("Optional short id for the uid (default: made from the name). Two sessions on one day need different slugs"),
  type: z.enum(PLAN_TYPES).optional().describe("Ride (outdoor), VirtualRide (Zwift), Run or WeightTraining. Required for an anchor"),
  duration_minutes: z.number().int().min(PLAN_MIN_SECS / 60).max(PLAN_MAX_SECS / 60).optional().describe("Planned length in minutes (anchors only)"),
  indoor: z.boolean().optional().describe("true for an indoor session (anchors only)"),
  description: z.string().optional().describe("Plain text, max 1000 characters. NOT Intervals workout syntax: a line starting with - or like 3x is refused. Give structure as `steps`"),
  steps: stepsSchema.optional().describe(STEPS_HELP),
});
type SessionIn = z.infer<typeof sessionShape>;

export const weekPlanInput = {
  week: z.string().optional().describe("The ISO week, e.g. 2026W49. Optional; if given it must be the CURRENT week or the call is refused"),
  sessions: z.array(sessionShape).min(1).max(MAX_SESSIONS).describe(`The week's sessions (1 to ${MAX_SESSIONS})`),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be written, write nothing. Pass false only after the athlete has said yes"),
};

export const updatePlannedInput = {
  key: z.string().describe("The planned session's key, e.g. gman-2026W49-thu-ftp-test: the `gman-...` text shown as `key` (also `external_id`) in get_weekly_summary planned.sessions or get_calendar. Not the uid. Must start gman-"),
  changes: z.object({
    date: z.string().optional().describe("Move it to this day (YYYY-MM-DD, inside the current week). The day in the key changes with it"),
    name: z.string().optional(),
    description: z.string().optional().describe("Plain text, max 1000 characters (no lines starting with - or like 3x). Any steps already on the session are kept"),
    steps: stepsSchema.optional().describe(`${STEPS_HELP}. Replaces the session's steps`),
    type: z.enum(PLAN_TYPES).optional(),
    duration_minutes: z.number().int().min(PLAN_MIN_SECS / 60).max(PLAN_MAX_SECS / 60).optional().describe("WORKOUT only. Ignored in favour of the steps when steps are given"),
    indoor: z.boolean().optional().describe("WORKOUT only"),
  }).describe("Only the fields to change"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show the change, write nothing. Pass false to really write"),
};

export const removePlannedInput = {
  key: z.string().describe("The planned session's key (the `gman-...` text shown as `key` / `external_id`, not the uid; current week)"),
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

// Steps (data) -> the rendered block and the length in seconds. Every problem is a plain refusal.
function stepsPart(steps: unknown, name: string, givenMinutes?: number): { block: string; seconds: number } {
  let block: string, seconds: number;
  try { const items = parseSteps(steps); block = renderSteps(items); seconds = totalSeconds(items); } catch (e) {
    throw new WriteRefused(`Refused: "${name}": ${(e as Error).message}. Nothing was written.`);
  }
  if (seconds < PLAN_MIN_SECS) throw new WriteRefused(`Refused: "${name}": the steps add up to under ${PLAN_MIN_SECS / 60} minutes.`);
  // moving_time comes from the steps. A length that was also given must roughly agree (within 10%), otherwise one of them is a mistake.
  if (givenMinutes !== undefined && Math.abs(givenMinutes * 60 - seconds) > seconds * 0.1) {
    throw new WriteRefused(`Refused: "${name}": duration_minutes (${givenMinutes}) disagrees with the steps (${Math.round(seconds / 60)} minutes). Leave duration_minutes out: the length is worked out from the steps.`);
  }
  return { block, seconds };
}
// The athlete's own words may not look like workout syntax (only the Worker writes that).
function plainText(text: string | undefined, name: string): string | undefined {
  const problem = freeTextProblem(text);
  if (problem) throw new WriteRefused(`Refused: "${name}": ${problem}`);
  return text;
}
const hasStepBlock = (description: unknown) => typeof description === "string" && splitDescription(description).block !== "";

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
  const text = plainText(textField(s.description, "description", MAX_DESCRIPTION), name);
  const day = dayOf(s.date);
  const key = planKey(week.label, day, slugify(s.slug?.trim() || name));
  const anchor = s.kind === "anchor";
  if (anchor && !s.type) throw new WriteRefused(`Refused: the anchor session "${name}" needs a type (Ride, VirtualRide, Run or WeightTraining).`);
  if (!anchor && (s.duration_minutes !== undefined || s.indoor !== undefined)) {
    throw new WriteRefused(`Refused: the bonus session "${name}" is a note and carries no duration or indoor flag (put it in the description).`);
  }
  if (s.steps !== undefined && !anchor) throw new WriteRefused(`Refused: the bonus session "${name}" is a note and cannot carry steps (only an anchor session, written as a WORKOUT, can).`);
  const fromSteps = s.steps !== undefined ? stepsPart(s.steps, name, s.duration_minutes) : undefined;
  const description = composeDescription(text, fromSteps?.block); // plain text, blank line, steps
  const movingTime = fromSteps?.seconds ?? (anchor && s.duration_minutes !== undefined ? s.duration_minutes * 60 : undefined);
  return {
    category: anchor ? "WORKOUT" : "NOTE",
    start_date_local: `${s.date}T00:00:00`,
    name,
    ...(description ? { description } : {}),
    ...(s.type ? { type: s.type } : {}),
    ...(movingTime !== undefined ? { moving_time: movingTime } : {}),
    ...(anchor && s.indoor !== undefined ? { indoor: s.indoor } : {}),
    external_id: key, // the key: identity is external_id + tag (never a uid, Intervals assigns its own)
    tags: [GMAN_TAG],
  };
}


// After a real PUT: any field we did NOT send that moved (the spec does not say whether a PUT is partial or full).
const SERVER_OWN = /^(icu_|ss_|updated$|push_errors$|carbs_|joules|uid$|end_date_local$)/;
function unexpectedMoves(before: any, after: any, sent: Record<string, unknown>) {
  if (!after || typeof after !== "object") return [];
  const out: { field: string; before: unknown; after: unknown }[] = [];
  for (const f of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    if (f in sent || SERVER_OWN.test(f) || (f === "workout_doc" && "description" in sent)) continue;
    if (JSON.stringify(before?.[f] ?? null) !== JSON.stringify(after[f] ?? null)) out.push({ field: f, before: before?.[f] ?? null, after: after[f] ?? null });
  }
  return out;
}

// Read-back: did Intervals turn the description into a structured workout? Only for sessions we sent with steps.
function structuredReport(sent: { key: string; event: any }[]) {
  const sessions = sent.map(({ key, event }) => ({ key, structured: isStructured(event?.workout_doc) }));
  const failed = sessions.filter((x) => !x.structured).map((x) => x.key);
  return { sessions, all: failed.length === 0, failed };
}
const NOT_STRUCTURED = (keys: string[]) =>
  `WARNING: ${keys.join(", ")} was sent with steps but intervals.icu did NOT turn it into a structured workout, so it will not reach Zwift or Garmin. Tell the athlete.`;

const pushErrorsOf = (events: any[]) =>
  events.filter((e) => Array.isArray(e?.push_errors) && e.push_errors.length > 0).map((e) => ({ key: e.external_id, push_errors: e.push_errors }));

// Find ONE planned session by key: refuses a key that is not ours, not in this week, or not found. Returns the stored event.
async function findOwnedPlanned(env: WriteEnv, key: string, week: PlanWeek, fetchFn?: FetchFn) {
  if (!key.startsWith(GMAN_PREFIX)) throw new WriteRefused(`Refused: ${key || "(empty)"} does not start with ${GMAN_PREFIX}, so it is not ours to change.`);
  const parsed = parsePlanKey(key);
  if (!parsed) throw new WriteRefused(`Refused: ${key} is not a planned-session key (expected gman-<ISO week>-<day>-<slug>).`);
  if (parsed.week !== week.label) throw new WriteRefused(`Refused: ${key} belongs to ${parsed.week}, not the current week ${week.label}.`);
  let event: any;
  try { event = await findByKey(env, key, parsed.date, fetchFn); } catch { throw new Error(READ_FAILED); }
  if (!event) throw new WriteRefused(`Refused: no planned session with key ${key} on ${parsed.date}. Check get_weekly_summary for the current keys.`);
  if (!isGmanOwned(event)) throw new WriteRefused(`Refused: the event ${key} is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  if (event.category !== "WORKOUT" && event.category !== "NOTE") throw new WriteRefused(`Refused: ${key} is not a planned session (category ${event.category}).`);
  if (asId(event.id) === undefined) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be changed.");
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
  const keys = wanted.map((b) => b.external_id as string);
  if (new Set(keys).size !== keys.length) throw new WriteRefused("Refused: two sessions have the same key (same day and slug). Give one a different slug.");

  // What is already on the calendar this week? (If this read fails nothing is written: no undo copy could be kept.)
  let events: any[];
  try { events = await listWeekPlanEvents(env, week, fetchFn); } catch {
    throw new Error("Could not read this week's calendar from intervals.icu, so nothing was written (no undo copy could be kept).");
  }
  const byKey = new Map(events.map((e) => [e.external_id as string, e]));
  for (const key of keys) {
    const e = byKey.get(key);
    if (e && !isGmanOwned(e)) throw new WriteRefused(`Refused: an event with key ${key} exists but is not tagged ${GMAN_TAG}, so it is not ours to change.`);
    if (e && asId(e.id) === undefined) throw new WriteRefused(`Refused: the existing event ${key} has no numeric id, so it cannot be changed.`);
  }
  const owned = ownedPlanEvents(events);

  const creates: Record<string, unknown>[] = [];
  const updates: { key: string; id: number; body: Record<string, unknown>; changes: ReturnType<typeof diffFields>; previous_version: Record<string, unknown> }[] = [];
  const unchanged: string[] = [];
  const previousList: { key: string; existed: boolean; id?: number; version: Record<string, unknown> | null }[] = [];
  for (const body of wanted) {
    const key = body.external_id as string;
    const have = byKey.get(key);
    if (!have) { creates.push(body); previousList.push({ key, existed: false, version: null }); continue; }
    const changes = diffFields(have, body);
    if (changes.length === 0) { unchanged.push(key); continue; }
    // keep tags the athlete added by hand, and make sure ours is there
    const merged = { ...body, tags: [...new Set([...(Array.isArray(have.tags) ? have.tags : []), GMAN_TAG])] };
    updates.push({ key, id: have.id as number, body: merged, changes, previous_version: keep(have) });
    previousList.push({ key, existed: true, id: have.id as number, version: keep(have) });
  }
  // WORKOUTs without steps are calendar-only: they do not reach Zwift or Garmin (CONFIRMED live, 2 Dec 2026).
  const calendarOnly = wanted.filter((b) => b.category === "WORKOUT" && !hasStepBlock(b.description)).map((b) => b.external_id as string);
  const left = owned.filter((e) => !keys.includes(e.external_id)).map((e) => ({ key: e.external_id, name: e.name, date: String(e.start_date_local).slice(0, 10) }));
  const isUpdate = owned.length > 0;
  const base = {
    week: week.label, week_start: week.monday, week_end: week.sunday,
    tier: "confirm", first_write_of_week: !isUpdate, is_update: isUpdate,
    will_create: creates.map((b) => ({ key: b.external_id, date: String(b.start_date_local).slice(0, 10), category: b.category, name: b.name, type: b.type, moving_time: b.moving_time, indoor: b.indoor, description: b.description })),
    will_update: updates.map(({ key, changes, previous_version }) => ({ key, changes, previous_version })), unchanged, left_untouched: left,
    ...(calendarOnly.length ? { calendar_only: calendarOnly, calendar_only_note: "These WORKOUTs have no steps, so they are calendar-only and will NOT appear on Zwift or Garmin. Tell the athlete, or give them steps." } : {}),
    ...(left.length ? { note: "Sessions already planned this week but not in this request are left as they are. Use remove_planned_session to drop one." } : {}),
  };
  if (creates.length === 0 && updates.length === 0) {
    return asResult({ ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `Week ${week.label}: every session is already on the calendar as asked (nothing to write)` });
  }
  // New sessions: ONE bulk POST. Changed sessions: one PUT by id each. (We never rely on Intervals matching a uid.)
  const requests: WriteRequest[] = [];
  if (creates.length) requests.push({ method: "POST", path: bulkPath(env), query: BULK_QUERY, body: creates });
  for (const u of updates) requests.push({ method: "PUT", path: eventPath(env, u.id), body: u.body, group: "plan" });
  const described = requests.map((r) => describeRequest(r, checkWrite(env, r).path)); // the same checks a real write must pass (also proves the group is on)
  const line = `Week ${week.label}: ${isUpdate ? "update" : "plan"}, ${creates.length} to add, ${updates.length} to change${unchanged.length ? `, ${unchanged.length} already as asked` : ""}`;

  if (dryRun) {
    return asResult({ ...base, dry_run: true, undoable: true, request: described[0], requests: described, summary: `${line} (dry run, nothing written)` });
  }
  undoLogOf(env); // refuses when the undo log is missing
  const entry: UndoEntry = {
    tool: "write_week_plan", time: now.toISOString(), group: "plan",
    endpoint: { method: requests[0].method, path: checkWrite(env, requests[0]).path, ...(requests[0].query ? { query: { ...BULK_QUERY } } : {}) },
    previous: { week: week.label, sessions: previousList }, new: { week: week.label, sessions: [...creates, ...updates.map((u) => u.body)] }, before_record: null, undoable: true,
  };
  // Several requests, one after the other. If a later one fails the earlier ones stay done and the undo log stays: the answer says so.
  const send = async () => {
    const out: { created: any[]; updated: any[]; failed?: string } = { created: [], updated: [] };
    let done = 0;
    if (creates.length) { const r = await guardedWrite(env, requests[0], fetchFn); out.created = Array.isArray(r) ? r : []; done++; }
    for (const [i, u] of updates.entries()) {
      try { out.updated.push(await guardedWrite(env, requests[(creates.length ? 1 : 0) + i], fetchFn)); done++; } catch (err) {
        if (done === 0) throw err;
        out.failed = `${u.key}${err instanceof IntervalsError ? ` (${err.statusText})` : ""}`;
        break;
      }
    }
    return out;
  };
  const afterWrite = (r: Awaited<ReturnType<typeof send>>) => {
    const ids: Record<string, number> = {};
    r.created.forEach((e, i) => {
      const id = asId(e?.id), k = typeof e?.external_id === "string" ? e.external_id : (creates[i]?.external_id as string | undefined);
      if (id !== undefined && k) ids[k] = id;
    });
    updates.slice(0, r.updated.length).forEach((u) => { ids[u.key] = u.id; });
    return { keys: ids };
  };
  const result = await logThenWrite(env, now, entry, send, "the weekly plan", afterWrite);
  const list = [...result.created, ...result.updated];
  const warnings: string[] = [];
  if (result.created.length !== creates.length) warnings.push(`intervals.icu answered with ${result.created.length} new event(s) for ${creates.length} sent: check the calendar.`);
  if (result.failed) warnings.push(`intervals.icu refused the change to ${result.failed}; the sessions before it were written. undo_last_write puts everything back.`);
  for (const [i, e] of result.created.entries()) {
    const sent = creates[i]?.external_id;
    if (typeof e?.external_id === "string" && sent && e.external_id !== sent) warnings.push(`intervals.icu kept the key ${e.external_id} (asked for ${String(sent)}).`);
  }
  const push_errors = pushErrorsOf(list);
  const ids = afterWrite(result).keys;
  // Which sessions went in with steps, and did the answer show a structured workout for each?
  const sentWithSteps = [
    ...creates.map((b, i) => ({ key: b.external_id as string, body: b, event: result.created[i] })),
    ...updates.slice(0, result.updated.length).map((u, i) => ({ key: u.key, body: u.body, event: result.updated[i] })),
  ].filter((x) => hasStepBlock(x.body.description));
  const structured = sentWithSteps.length ? structuredReport(sentWithSteps) : undefined;
  if (structured && !structured.all) warnings.push(NOT_STRUCTURED(structured.failed));
  return asResult({
    ...base, dry_run: false, undoable: true, event_ids: Object.entries(ids).map(([key, id]) => ({ key, id })),
    ...(structured ? { structured: structured.all, sessions_structured: structured.sessions } : {}),
    ...(push_errors.length ? { push_errors } : {}), ...(warnings.length ? { warnings } : {}),
    summary: `${line} (written, can be undone)${structured && !structured.all ? `. ${NOT_STRUCTURED(structured.failed)}` : ""}`,
  });
}

// ---------------------------------------------------------------------------------------------
// update_planned_session
// ---------------------------------------------------------------------------------------------
export async function updatePlannedSessionTool(
  env: WriteEnv,
  args: { key: string; changes: { date?: string; name?: string; description?: string; steps?: unknown; type?: (typeof PLAN_TYPES)[number]; duration_minutes?: number; indoor?: boolean }; dry_run?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false;
  const week = currentWeek(env, now);
  const key = String(args.key ?? "").trim();
  const existing = await findOwnedPlanned(env, key, week, fetchFn);
  const c = args.changes ?? {};
  const isNote = existing.category === "NOTE";
  if (isNote && (c.duration_minutes !== undefined || c.indoor !== undefined)) throw new WriteRefused("Refused: a bonus session is a note and carries no duration or indoor flag.");

  if (isNote && c.steps !== undefined) throw new WriteRefused("Refused: a bonus session is a note and cannot carry steps (only a WORKOUT can).");
  const want: Record<string, unknown> = {};
  if (c.name !== undefined) want.name = textField(c.name, "name", MAX_NAME, true);
  const fromSteps = c.steps !== undefined ? stepsPart(c.steps, String(existing.name ?? key), c.duration_minutes) : undefined;
  if (c.description !== undefined || fromSteps) {
    // plain text (new, or the old one) + step block (new, or the old one kept as it is): changing the words never drops the steps
    const old = splitDescription(typeof existing.description === "string" ? existing.description : undefined);
    const text = c.description !== undefined ? plainText(textField(c.description, "description", MAX_DESCRIPTION), key) : old.text;
    const keptBlock = old.block && !descriptionProblem(old.block, "WORKOUT") ? old.block : undefined;
    want.description = composeDescription(text, isNote ? undefined : (fromSteps?.block ?? keptBlock)) ?? "";
  }
  if (c.type !== undefined) want.type = c.type;
  if (fromSteps) want.moving_time = fromSteps.seconds; // the steps decide the length
  else if (c.duration_minutes !== undefined) want.moving_time = c.duration_minutes * 60;
  if (c.indoor !== undefined) want.indoor = c.indoor;
  const oldDate = String(existing.start_date_local).slice(0, 10);
  let newKey = key;
  if (c.date !== undefined) {
    requireInWeek(c.date, week, "the new date");
    if (c.date !== oldDate) {
      const slug = parsePlanKey(key)!.slug;
      newKey = planKey(week.label, dayOf(c.date), slug);
      let clash: any;
      try { clash = await findByKey(env, newKey, c.date, fetchFn); } catch { throw new Error(READ_FAILED); }
      if (clash) throw new WriteRefused(`Refused: ${newKey} already exists on ${c.date}. Give the session a different day or remove the other one first.`);
      want.start_date_local = `${c.date}T${String(existing.start_date_local).slice(11, 19) || "00:00:00"}`;
      want.external_id = newKey;
    }
  }
  const changes = diffFields(existing, want);
  const before = keep(existing);
  const base = { key, new_key: newKey, event_id: existing.id, tier: "tell", before };
  if (changes.length === 0) return asResult({ ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `${key}: no change needed (nothing written)` });

  // The whole allowed record goes in every time, so external_id and the g-man tag can never be lost, whatever a PUT does with missing fields.
  const body: Record<string, unknown> = { ...before, ...want, tags: [...new Set([...(Array.isArray(existing.tags) ? existing.tags : []), GMAN_TAG])] };
  const req: WriteRequest = { method: "PUT", path: eventPath(env, existing.id), body, group: "plan" };
  const { path } = checkWrite(env, req);
  const moved = c.date !== undefined && c.date !== oldDate;
  const shown = changes.filter((x) => !["start_date_local", "external_id"].includes(x.field)).map((x) => x.field);
  const line = `${moved ? `Moved ${key} to ${dayLabel(c.date!)}` : `Changed ${key}`}${shown.length ? `: ${shown.join(", ")}` : ""}`;
  const calendarOnly = existing.category === "WORKOUT" && !hasStepBlock(body.description);
  const answer = { ...base, after: keep(body), changes, ...(calendarOnly ? { calendar_only: true, calendar_only_note: "This WORKOUT has no steps, so it is calendar-only and will NOT appear on Zwift or Garmin. Tell the athlete, or give it steps." } : {}) };
  if (dryRun) return asResult({ ...answer, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });

  const entry: UndoEntry = {
    tool: "update_planned_session", time: now.toISOString(), group: "plan",
    endpoint: { method: "PUT", path }, previous: before, new: body, before_record: existing, undoable: true,
  };
  const saved: any = await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the change", (r: any) => ({ event_id: asId(r?.id) ?? (existing.id as number) }));
  const warnings: string[] = [];
  if (saved && typeof saved === "object" && typeof saved.external_id === "string" && saved.external_id !== body.external_id) {
    warnings.push(`intervals.icu kept the key ${saved.external_id} (asked for ${String(body.external_id)}): the day in the key no longer matches the date.`);
  }
  const unexpected = unexpectedMoves(existing, saved, body);
  const push_errors = pushErrorsOf(saved ? [saved] : []);
  const structured = hasStepBlock(body.description) ? structuredReport([{ key: newKey, event: saved }]) : undefined;
  if (structured && !structured.all) warnings.push(NOT_STRUCTURED(structured.failed));
  return asResult({
    ...answer, dry_run: false, undoable: true, unexpected_changes: unexpected,
    ...(structured ? { structured: structured.all } : {}),
    ...(push_errors.length ? { push_errors } : {}), ...(warnings.length ? { warnings } : {}),
    summary: `${line} (written${unexpected.length ? `; CHECK: ${unexpected.length} unexpected change(s)` : ""}, can be undone)${structured && !structured.all ? `. ${NOT_STRUCTURED(structured.failed)}` : ""}`,
  });
}

// ---------------------------------------------------------------------------------------------
// remove_planned_session
// ---------------------------------------------------------------------------------------------
export async function removePlannedSessionTool(env: WriteEnv, args: { key: string; dry_run?: boolean }, fetchFn?: FetchFn, now: Date = new Date()) {
  const dryRun = args.dry_run !== false;
  const week = currentWeek(env, now);
  const key = String(args.key ?? "").trim();
  const existing = await findOwnedPlanned(env, key, week, fetchFn);
  const req: WriteRequest = { method: "DELETE", path: eventPath(env, existing.id), group: "plan" };
  const { path } = checkWrite(env, req);
  const line = `Removed ${key} (${existing.name ?? "unnamed"}, ${dayLabel(String(existing.start_date_local).slice(0, 10))})`;
  const base = { key, event_id: existing.id, tier: "tell", removing: keep(existing) };
  if (dryRun) return asResult({ ...base, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });
  const entry: UndoEntry = {
    tool: "remove_planned_session", time: now.toISOString(), group: "plan",
    endpoint: { method: "DELETE", path }, previous: keep(existing), new: { external_id: key, removed: true }, before_record: existing, undoable: true,
  };
  await logThenWrite(env, now, entry, () => guardedWrite(env, req, fetchFn), "the removal", () => ({ event_id: existing.id as number }));
  return asResult({ ...base, dry_run: false, undoable: true, summary: `${line} (written, can be undone)` });
}

// ---------------------------------------------------------------------------------------------
// UNDO of the three plan tools (called by undo_last_write in writetools.ts). Restores or deletes exactly what the write changed:
//   write_week_plan        new sessions are deleted (one DELETE by id each); changed ones are put back (one PUT by id each)
//   update_planned_session the previous record is put back with a PUT by id
//   remove_planned_session the session is created again with a bulk POST (upsertOnUid=false) of one
// FINDING EACH EVENT: by the id kept in the log (GET events/{eventId}); an entry without ids is found by its key on its day.
// "Gone" is reported only for a 404 (or a key not on that day). Every event must carry external_id gman- AND tag g-man, and must still
// look as the write left it (name, description, category, type, length, indoor, day; Intervals' own extras are ignored).
// The DRY RUN follows the same path and lists the requests it would send.
// ---------------------------------------------------------------------------------------------
const DRIFT_FIELDS = ["name", "description", "category", "type", "moving_time", "indoor"] as const;

function drifted(current: any, written: Record<string, unknown>): string[] {
  const out: string[] = DRIFT_FIELDS.filter((f) => f in written && (current?.[f] ?? undefined) !== (written[f] ?? undefined));
  if (typeof written.start_date_local === "string" && String(current?.start_date_local ?? "").slice(0, 10) !== written.start_date_local.slice(0, 10)) out.push("start_date_local");
  return out;
}

// Looks events up for undo: by logged id when there is one, else by key from ONE read of the day range (made on first need).
function eventFinder(env: WriteEnv, entry: UndoEntry, oldest: string, newest: string, fetchFn?: FetchFn) {
  let range: Map<string, any> | undefined;
  return async (key: string, id: number | undefined): Promise<any | undefined> => {
    try {
      if (id !== undefined) return await getEventById(env, id, fetchFn);
      if (!range) {
        const list = await intervalsGet(env, `events?oldest=${oldest}&newest=${newest}&category=WORKOUT,NOTE`, fetchFn);
        if (!Array.isArray(list)) throw new Error("bad answer");
        range = new Map(list.filter((e: any) => typeof e?.external_id === "string").map((e: any) => [e.external_id as string, e]));
      }
      return range.get(key);
    } catch { throw new Error(READ_FAILED); }
  };
}

function requireOwned(current: any, key: string) {
  if (!isGmanOwned(current)) throw new WriteRefused(`Refused: the event ${key} is not tagged ${GMAN_TAG} (or has no ${GMAN_PREFIX} external_id), so it is not ours to change.`);
  if (asId(current.id) === undefined) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be changed.");
}

export async function undoPlan(env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date()) {
  undoLogOf(env); // refuses when the undo log is missing
  const base = { undoing: { tool: entry.tool, time: entry.time } };
  const incomplete = () => new WriteRefused("Undo of this plan write is not possible: its log record is incomplete.");
  const requests: WriteRequest[] = [];
  let line: string;
  const gone: string[] = [];

  if (entry.tool === "write_week_plan") {
    const written = (entry.new as any).sessions as Record<string, unknown>[] | undefined;
    const prev = (entry.previous as any).sessions as { key?: string; uid?: string; existed: boolean; version: Record<string, unknown> | null }[] | undefined;
    if (!Array.isArray(written) || !Array.isArray(prev) || written.length === 0) throw incomplete();
    const dates = written.map((b) => String(b.start_date_local).slice(0, 10)).sort();
    const find = eventFinder(env, entry, dates[0], dates[dates.length - 1], fetchFn);
    const puts: WriteRequest[] = [], deletes: WriteRequest[] = [];
    for (const w of written) {
      const key = keyOf(w), p = prev.find((x) => String(x.key ?? x.uid) === key);
      if (!parsePlanKey(key) || !p) throw incomplete();
      const cur = await find(key, asId(entry.result_ids?.keys?.[key]));
      if (!cur) { gone.push(key); continue; }
      requireOwned(cur, key);
      const d = drifted(cur, w);
      if (d.length) {
        // A change that was never sent (a later step failed): the event still looks as it did before, so there is nothing to put back.
        if (p.existed && p.version && drifted(cur, p.version).length === 0) continue;
        throw new WriteRefused(`Refused: ${key} was changed again since (${d.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
      }
      if (p.existed && p.version) puts.push({ method: "PUT", path: eventPath(env, cur.id), body: keep(p.version), group: "plan" }); // restores first, deletes after
      else deletes.push({ method: "DELETE", path: eventPath(env, cur.id), group: "plan" });
    }
    requests.push(...puts, ...deletes);
    line = `Undo: ${deletes.length} planned session(s) removed, ${puts.length} put back as before`;
  } else if (entry.tool === "update_planned_session") {
    const written = entry.new as Record<string, unknown>;
    const key = keyOf(written);
    const date = String(written.start_date_local ?? "").slice(0, 10);
    if (!parsePlanKey(key) || !DATE.test(date)) throw incomplete();
    const cur = await eventFinder(env, entry, date, date, fetchFn)(key, asId(entry.result_ids?.event_id));
    if (!cur) return { markUndone: !dryRun, data: { ...base, key, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `The session ${key} is not on the calendar any more (nothing to undo).` } };
    requireOwned(cur, key);
    const d = drifted(cur, written);
    if (d.length) throw new WriteRefused(`Refused: ${key} was changed again since (${d.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
    requests.push({ method: "PUT", path: eventPath(env, cur.id), body: keep(entry.previous), group: "plan" });
    line = `Undo: put ${keyOf(entry.previous) || key} back as it was`;
  } else {
    const prev = entry.previous;
    const key = keyOf(prev), date = String(prev.start_date_local ?? "").slice(0, 10);
    if (!parsePlanKey(key) || !DATE.test(date)) throw incomplete();
    // The removed event's id no longer exists, so look for the key on its day: is the session already back?
    const back = await eventFinder(env, entry, date, date, fetchFn)(key, undefined);
    if (back) {
      if (!isGmanOwned(back)) throw new WriteRefused(`Refused: an event with key ${key} is on ${date} but is not tagged ${GMAN_TAG}, so it is not ours to touch.`);
      return { markUndone: !dryRun, data: { ...base, key, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `The session ${key} is already back on the calendar (nothing to restore).` } };
    }
    requests.push({ method: "POST", path: bulkPath(env), query: { ...BULK_QUERY }, body: [keep(prev)] });
    line = `Undo: put the removed session ${key} back`;
  }

  const described = requests.map((r) => describeRequest(r, checkWrite(env, r).path)); // every request passes the guard before anything is sent
  const answer = { ...base, ...(gone.length ? { already_gone: gone } : {}), requests: described };
  if (requests.length === 0) {
    return { markUndone: !dryRun, data: { ...answer, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: "Every session of that write is already gone from the calendar (nothing to undo)." } };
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
        throw new PartialUndo(`Undo is only partly done (${done} of ${requests.length} steps). Run undo_last_write again to finish: steps already done are skipped.`);
      }
      done++;
    }
  }, "the undo");
  return { markUndone: true, data: { ...answer, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
