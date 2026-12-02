// add_calendar_event (issue #55, group "calendar", tier "tell") and the undo of it.
// Every request goes through guardedWrite() in writes.ts, which enforces the category list, the field list and the
// ownership fields. Nothing in this file talks to intervals.icu with a non-GET request directly.
//
// IDENTITY (corrected 2 Dec 2026 after the first live write): an entry is ours when its external_id (the "key") starts
// "gman-" AND it carries the tag "g-man". Intervals REPLACES any uid we send with its own UUID, so the uid is opaque and
// never used, never sent, and never trusted. Because upsertOnUid therefore never matches, we do our OWN upsert:
//   1. look the key up on the start day (findByKey: events of that day, matched on external_id),
//   2. found and ours      -> PUT /api/v1/athlete/{id}/events/{eventId}   (an update; undo restores the previous version)
//      found, not ours     -> refuse
//      not found           -> POST /api/v1/athlete/{id}/events?upsertOnUid=false   (the query is REQUIRED by the spec)
//
// WHAT THE TOOL DOES
//   - Creates or updates ONE calendar entry (sick, injured, holiday, note or a race).
//   - The key is "gman-<category>-<start date>-<name slug>", worked out from the content, so asking for the same entry twice
//     finds the first one and updates it instead of duplicating it.
//   - Tier "tell": Claude writes, then tells the athlete in one line what it added and that it can be undone.
//   - Edit and delete tools are NOT built (the ticket does not ask for them). Undo is the only way an event is removed.
//   - The undo log is written BEFORE the write, so it cannot hold the event id Intervals hands back. After a successful
//     write the same log entry is updated with `result_ids` (the event id). Undo uses that id (GET events/{eventId});
//     an entry without it (older entries) is found again by its key on the start day.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Event / EventEx schemas)
//   - CONFIRMED (live, 2 Dec 2026): Intervals replaces a non-UUID uid with its own UUID; external_id and tags are kept; a
//     single-day event gets end_date_local = start + 1 day. (So undo's drift check ignores end_date_local.)
//   - CONFIRMED (live, 2 Dec 2026): end_date_local is EXCLUSIVE. A NOTE sent with start 2026-09-18 and end_date_local
//     2026-09-20T00:00:00 was stored exactly so (and shows as covering 18 and 19 Sep only). So the tool's end_date is the athlete's
//     LAST day, inclusive, and we send end_date + 1 day. A single day is sent with NO end_date_local (Intervals stores start + 1).
//     If a stored single-day entry has a longer span (it was multi-day before), we send start + 1 to shrink it.
//   - UNCONFIRMED: race events need a type (HTTP 422 seen live on all four race adds, reason not captured; intervals.icu's error text is
//     now kept in the refusal message). The tool therefore requires `type` (Event.type, a sport such as Ride or VirtualRide) for races.
//   - CONFIRMED (live, 2 Dec 2026): an identical repeat add_calendar_event used to PUT an unchanged event and log a useless undo entry.
//     Now only the fields WE send are compared with the stored event (diffFields; Intervals' extras such as id, uid and
//     end_date_local on a single day are ignored). Nothing differs -> no_change: true, NO request, NO undo entry, also on a dry run.
//   - Body fields we send: category, start_date_local ("YYYY-MM-DDT00:00:00"), end_date_local (same shape, optional),
//     name, description (optional), external_id, tags. NEVER uid. The answer is the saved Event, with its numeric `id`.
//   - GET events/{eventId} (spec: operation getEvent) returns one event; a 404 means it is gone. Any other error is an error.
//   - UNCONFIRMED: whether a PUT replaces the whole event or only the fields we send. We always send every field we want
//     (keeping tags the athlete added by hand), and undo of an update sends the previous values of the same fields.
//   - Finding an existing entry is a GET of events?oldest=<start>&newest=<start>, matched on external_id. The key contains the
//     start date, so the entry is on that day. If that look-up fails the write is REFUSED (we cannot keep an undo copy).
//   - DELETE events/{id} (single id) is used only by undo, after the event's external_id and tag have been checked.
import { z } from "zod";
import { IntervalsError, intervalsGet, shiftDate, type FetchFn } from "./intervals";
import { CALENDAR_CATEGORIES, GMAN_PREFIX, GMAN_TAG, clearCalendarCache, slugify } from "./calendar";
import {
  CALENDAR_SPORT_TYPES, CALENDAR_WRITE_FIELDS, WriteRefused, asResult, checkWrite, describeRequest, guardedWrite, isGmanOwned, logThenWrite, undoLogOf,
  type UndoEntry, type WriteEnv, type WriteRequest,
} from "./writes";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 1000;
const RACE_CATEGORY_NAMES: readonly string[] = ["RACE_A", "RACE_B", "RACE_C"];

// Add one day (YYYY-MM-DD in, YYYY-MM-DDT00:00:00 out): the exclusive end that intervals.icu wants for an inclusive last day.
const exclusiveEnd = (lastDay: string) => `${shiftDate(lastDay, 1)}T00:00:00`;

export const calendarEventInput = {
  category: z.enum(CALENDAR_CATEGORIES).describe("SICK, INJURED, HOLIDAY, NOTE, or RACE_A / RACE_B / RACE_C. Nothing else is accepted (never WORKOUT or PLAN)"),
  start_date: z.string().describe("First day, YYYY-MM-DD (the athlete's local date)"),
  end_date: z.string().optional().describe("The LAST day, INCLUSIVE, YYYY-MM-DD, for entries that span days (illness, holiday): \"18 to 20 Sep\" is start_date 2026-09-18, end_date 2026-09-20. The tool converts it for intervals.icu, whose own end_date_local is exclusive. Omit for a single day"),
  type: z.enum(CALENDAR_SPORT_TYPES).optional().describe("Sport type. REQUIRED for races (RACE_A/B/C): Zwift Racing League -> VirtualRide, an Audax or sportive -> Ride, a gravel race -> GravelRide, a running race -> Run. Optional for SICK, INJURED, HOLIDAY and NOTE"),
  name: z.string().describe("Short title, e.g. \"Flu\" or \"Club TT\" (max 100 characters)"),
  description: z.string().optional().describe("Optional longer text (max 1000 characters)"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be added, write nothing. Pass false to really write"),
};

// A valid calendar date written as YYYY-MM-DD (rejects 2026-02-31 and the like).
const validDate = (d: string) => DATE.test(d) && shiftDate(d, 0) === d;

// slugify lives in calendar.ts (the weekly plan uses it too); re-exported here for the existing imports.
export { slugify };

// The key (sent as external_id): gman-<category>-<start date>-<name slug>, e.g. gman-sick-2026-11-02-flu. Same content, same key.
export const calendarKey = (category: string, start: string, name: string) =>
  `${GMAN_PREFIX}${category.toLowerCase().replace(/_/g, "")}-${start}-${slugify(name)}`;

// Only these fields are ever copied from an existing event into the undo copy (the same list the guard allows; no uid).
export const keepFields = (e: any, fields: readonly string[] = CALENDAR_WRITE_FIELDS): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (e?.[f] !== undefined && e[f] !== null) out[f] = e[f];
  }
  return out;
};

// Field by field difference between what is stored and what we want to write. ONLY the fields present in `want` are compared, so
// Intervals' own extras (id, uid, end_date_local on a single day, ...) never count. Dates are compared to the second, and a tag
// list counts as equal when every tag we want is already there. Empty result = writing would change nothing.
export function diffFields(have: any, want: Record<string, unknown>): { field: string; from: unknown; to: unknown }[] {
  const out: { field: string; from: unknown; to: unknown }[] = [];
  for (const [f, to] of Object.entries(want)) {
    let from = have?.[f];
    if ((f === "start_date_local" || f === "end_date_local") && typeof from === "string") from = from.slice(0, 19);
    if (f === "tags") {
      const mine = new Set(Array.isArray(from) ? from : []);
      if ((to as string[]).every((t) => mine.has(t))) continue;
    } else if (from === to) continue;
    out.push({ field: f, from: from ?? null, to });
  }
  return out;
}

// Find the event with this key (external_id) on its start day. Throws if the call fails (the caller refuses to write then).
export async function findByKey(env: WriteEnv, key: string, date: string, fetchFn?: FetchFn): Promise<any | undefined> {
  const list = await intervalsGet(env, `events?oldest=${date}&newest=${date}`, fetchFn);
  if (!Array.isArray(list)) throw new Error("Unexpected response from intervals.icu");
  return list.find((e: any) => e?.external_id === key);
}

// One event by Intervals' own numeric id (GET /athlete/{id}/events/{eventId}). Returns undefined ONLY for a 404 ("gone");
// every other failure throws, so a bad answer is never mistaken for "already deleted".
export async function getEventById(env: WriteEnv, id: number | string, fetchFn?: FetchFn): Promise<any | undefined> {
  if (!/^\d+$/.test(String(id))) throw new Error("The event id is not a number.");
  try {
    const e = await intervalsGet(env, `events/${id}`, fetchFn);
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("Unexpected response from intervals.icu");
    return e;
  } catch (err) {
    if (err instanceof IntervalsError && err.status === 404) return undefined;
    throw err;
  }
}

const eventPath = (env: WriteEnv, id: unknown) => `athlete/${env.INTERVALS_ATHLETE_ID}/events/${id}`;
const asId = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

export async function addCalendarEventTool(
  env: WriteEnv,
  args: { category: (typeof CALENDAR_CATEGORIES)[number]; start_date: string; end_date?: string; name: string; description?: string; type?: (typeof CALENDAR_SPORT_TYPES)[number]; dry_run?: boolean },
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

  if (args.type !== undefined && !(CALENDAR_SPORT_TYPES as readonly string[]).includes(args.type)) {
    throw new WriteRefused(`Refused: type must be one of ${CALENDAR_SPORT_TYPES.join(", ")}. Nothing was written.`);
  }
  // A race without a sport type was rejected by intervals.icu (HTTP 422, seen live). Refuse BEFORE any request.
  if (RACE_CATEGORY_NAMES.includes(args.category) && args.type === undefined) {
    throw new WriteRefused(`Refused: a race needs a sport type (${CALENDAR_SPORT_TYPES.join(", ")}), e.g. Zwift Racing League -> VirtualRide, an Audax or sportive -> Ride. Ask the athlete if it is not clear. Nothing was written.`);
  }

  const key = calendarKey(args.category, args.start_date, name);
  const multiDay = !!args.end_date && args.end_date > args.start_date;
  const fresh = {
    category: args.category,
    start_date_local: `${args.start_date}T00:00:00`,
    ...(multiDay ? { end_date_local: exclusiveEnd(args.end_date!) } : {}),
    name,
    ...(description ? { description } : {}),
    ...(args.type ? { type: args.type } : {}),
    external_id: key,
  };
  // The guard first (group switch, field and value rules), BEFORE any look-up, so a switched-off group costs no request at all.
  checkWrite(env, { method: "POST", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events`, query: { upsertOnUid: false }, body: { ...fresh, tags: [GMAN_TAG] } });
  // Is there already one with this key? Then this is an update (PUT by id), and undo must restore the old version.
  let existing: any;
  try {
    existing = await findByKey(env, key, args.start_date, fetchFn);
  } catch {
    throw new Error("Could not check intervals.icu for an existing entry, so nothing was written (no undo copy could be kept).");
  }
  if (existing && !isGmanOwned(existing)) {
    throw new WriteRefused(`Refused: an event with external_id ${key} exists but is not tagged ${GMAN_TAG}, so it is not ours to change.`);
  }
  if (existing && asId(existing.id) === undefined) throw new WriteRefused("Refused: the existing event has no numeric id, so it cannot be updated.");

  // A single day sends no end (Intervals stores start + 1). But if the stored entry spans more than that, send start + 1 so it shrinks.
  const singleDayEnd = exclusiveEnd(args.start_date);
  const shrink = !multiDay && typeof existing?.end_date_local === "string" && existing.end_date_local.slice(0, 19) !== singleDayEnd;
  const body: Record<string, unknown> = {
    ...fresh,
    ...(shrink ? { end_date_local: singleDayEnd } : {}),
    // keep tags the athlete added by hand on an update, and make sure ours is there
    tags: [...new Set([...(Array.isArray(existing?.tags) ? existing.tags : []), GMAN_TAG])],
  };
  const req: WriteRequest = existing
    ? { method: "PUT", path: eventPath(env, existing.id), body, group: "calendar" }
    : { method: "POST", path: `athlete/${env.INTERVALS_ATHLETE_ID}/events`, query: { upsertOnUid: false }, body };
  const { path } = checkWrite(env, req); // the same checks a real write must pass (also proves the group is on)

  // The summary shows the athlete's inclusive range (the last day), not Intervals' exclusive end.
  const span = multiDay ? `${args.start_date} to ${args.end_date}` : args.start_date;
  const line = `${existing ? "Updated" : "Added"} ${args.category} ${span}: ${name}`;
  const base = { event: body, key, replaces_existing: !!existing, ...(existing ? { event_id: existing.id, previous_version: keepFields(existing) } : {}) };

  // Already exactly like this? Then write nothing, log nothing (also on a dry run): the same call twice must not leave two undo steps.
  if (existing && diffFields(existing, body).length === 0) {
    return asResult({
      ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true,
      summary: `${args.category} ${span}: '${name}' is already on the calendar (nothing written)`,
    });
  }
  if (dryRun) {
    return asResult({ ...base, dry_run: true, undoable: true, request: describeRequest(req, path), summary: `${line} (dry run, nothing written)` });
  }

  undoLogOf(env); // refuses when the undo log is missing
  // Log first (a failed log means NO write). For an update the log holds the previous version; for a new entry, nothing.
  const entry: UndoEntry = {
    tool: "add_calendar_event", time: now.toISOString(), group: "calendar",
    endpoint: { method: req.method, path, ...(req.query ? { query: req.query } : {}) },
    previous: existing ? keepFields(existing) : {}, new: body, before_record: existing ?? null, undoable: true,
  };
  const saved: any = await logThenWrite(
    env, now, entry, () => guardedWrite(env, req, fetchFn), "the calendar entry",
    (result: any) => { const id = asId(result?.id) ?? asId(existing?.id); return id === undefined ? undefined : { event_id: id }; },
  );
  await clearCalendarCache(env); // so get_calendar shows the new entry at once
  return asResult({
    ...base, dry_run: false, undoable: true, event_id: asId(saved?.id) ?? existing?.id, key,
    summary: `${line} (written, can be undone)`,
  });
}

// ---------------------------------------------------------------------------------------------
// UNDO of add_calendar_event (called by undo_last_write in writetools.ts)
//   FINDING THE EVENT: by the event id kept in the log (GET events/{eventId}); an entry without one (older entries) by its key
//   on the start day. "Already gone" is reported ONLY when that GET answers 404, or the key is not on that day.
//   new entry      -> DELETE that one event by id (only if its external_id starts "gman-" AND it has the "g-man" tag)
//   updated entry  -> PUT the previous version back by id
// Refuses if name, description or category were edited by hand since (we would overwrite a newer decision). Other fields are
// not compared: Intervals adds end_date_local to single-day events by itself.
// The DRY RUN follows exactly the same lookup and shows the request it would send.
// ---------------------------------------------------------------------------------------------
export async function undoCalendarEvent(
  env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now: Date = new Date(),
) {
  undoLogOf(env); // refuses when the undo log is missing
  // Older log entries hold the key under both uid and external_id.
  const key = String(entry.new.external_id ?? entry.new.uid ?? "");
  const startDate = String(entry.new.start_date_local ?? "").slice(0, 10);
  if (!key.startsWith(GMAN_PREFIX) || !DATE.test(startDate)) throw new WriteRefused("Undo of this calendar entry is not possible: its log record is incomplete.");

  const loggedId = asId(entry.result_ids?.event_id);
  let current: any;
  try {
    current = loggedId !== undefined ? await getEventById(env, loggedId, fetchFn) : await findByKey(env, key, startDate, fetchFn);
  } catch {
    throw new Error("Could not read the calendar from intervals.icu, so nothing was changed.");
  }
  const base = { undoing: { tool: entry.tool, time: entry.time }, key, found_by: loggedId !== undefined ? "event id" : "key" };
  if (!current) {
    return { markUndone: !dryRun, data: { ...base, dry_run: dryRun, undoable: false, nothing_to_change: true, no_change: true, summary: `The entry ${key} is already gone from the calendar (nothing to undo).` } };
  }
  if (!isGmanOwned(current)) {
    throw new WriteRefused(`Refused: the event ${key} is not tagged ${GMAN_TAG} (or has no ${GMAN_PREFIX} external_id), so it is not ours to change.`);
  }
  // `type` is compared only when we sent one (Intervals may fill in a type by itself on entries we sent none for).
  const drifted = ["name", "description", "category", ...(entry.new.type !== undefined ? ["type"] : [])].filter((f) => (current[f] ?? undefined) !== (entry.new[f] ?? undefined));
  if (drifted.length > 0) {
    throw new WriteRefused(`Refused: the calendar entry was changed again since (${drifted.join(", ")}), so undo would overwrite that. Fix it by hand in intervals.icu.`);
  }
  const id = asId(current.id);
  if (id === undefined) throw new WriteRefused("Refused: the event has no numeric id, so it cannot be changed.");

  const restoring = !!entry.before_record;
  const req: WriteRequest = restoring
    ? { method: "PUT", path: eventPath(env, id), body: keepFields(entry.previous), group: "calendar" } // keepFields drops any old-style uid
    : { method: "DELETE", path: eventPath(env, id), group: "calendar" };
  const { path } = checkWrite(env, req);
  const line = restoring ? `Undo: restored the previous version of ${key}` : `Undo: removed the calendar entry ${key}`;
  const answer = { ...base, event_id: id, restored_previous_version: restoring, request: describeRequest(req, path) };
  if (dryRun) return { markUndone: false, data: { ...answer, dry_run: true, undoable: false, summary: `${line} (dry run, nothing written)` } };

  const log: UndoEntry = {
    tool: "undo_last_write", time: now.toISOString(), group: "calendar",
    endpoint: { method: req.method, path }, previous: keepFields(current), new: restoring ? keepFields(entry.previous) : {},
    before_record: current, undoable: false,
  };
  await logThenWrite(env, now, log, () => guardedWrite(env, req, fetchFn), "the undo");
  await clearCalendarCache(env);
  return { markUndone: true, data: { ...answer, dry_run: false, undoable: false, summary: `${line} (written)` } };
}
