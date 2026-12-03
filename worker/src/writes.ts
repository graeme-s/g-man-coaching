// WRITE GUARDRAILS (issue #54, "B0"). This is the ONLY place the Worker may send anything to
// intervals.icu other than a plain read (GET). Every write tool goes through guardedWrite().
//
// Why one gate: this is the first code that changes a real athlete's data. So the rules are enforced HERE,
// in code, and the function THROWS if a rule is broken. A tool description alone is never enough.
//
// The checks, in order (the first failure throws a WriteRefused error and nothing is sent):
//   1. BAN LIST: things that must never happen (range deletes, deleting activities, device wellness fields...).
//   2. ALLOWLIST: the method + endpoint must be listed in ALLOWED_WRITES below.
//   3. GROUP SWITCH: the endpoint's group (thresholds, calendar, ...) must be listed in WRITE_GROUPS.
//   4. FIELD ALLOWLIST: every key in the body must be allowed for that endpoint (anything else throws).
//   5. QUERY ALLOWLIST: only the query parameters listed for that endpoint.
// Only then is the request sent, with the same API-key login as the reads.
//
// To add a write in a later release: add ONE entry to ALLOWED_WRITES (with its own field list) and a tool
// that calls guardedWrite(). Nothing else opens up. Entries for later groups are NOT added in this release.
import { BASE, IntervalsError, WRITE_TIMEOUT_MS, authHeaders, errorFromResponse, timedFetch, type FetchFn, type IntervalsEnv } from "./intervals";
import { CALENDAR_CATEGORIES, GMAN_PREFIX, GMAN_TAG, isGmanOwned } from "./calendar";
import { MAX_SESSIONS, parsePlanKey } from "./planweek";
import { descriptionProblem } from "./workoutsteps";
import { SCALE_MAX, SCALE_MIN, SUBJECTIVE_FIELDS } from "./wellnessscale";

// ---------------------------------------------------------------------------------------------
// GROUPS (per-group switches). WRITE_GROUPS in wrangler.toml is a comma list of these. It ships EMPTY.
// ---------------------------------------------------------------------------------------------
export const WRITE_GROUP_NAMES = ["thresholds", "calendar", "notes", "plan", "wellness"] as const;
export type WriteGroup = (typeof WRITE_GROUP_NAMES)[number];

// What the write code needs from the Worker environment.
export interface WriteEnv extends IntervalsEnv {
  // Comma list, e.g. "thresholds" or "calendar,notes". Empty or missing = no write tool exists at all.
  WRITE_GROUPS?: string;
  // The undo log lives in ONE SQLite-backed Durable Object (class UndoLog in undolog.ts), which is strongly consistent: an entry
  // written a moment ago is always found by the next undo. (KV was tried first and lagged by up to a minute.) Missing = no write.
  UNDO_LOG?: UndoLogNamespace;
}

// The groups switched on. Unknown names (typos) are ignored, which fails SAFE (a typo enables nothing).
export function enabledGroups(env: { WRITE_GROUPS?: string }): Set<WriteGroup> {
  const wanted = (env.WRITE_GROUPS ?? "").split(",").map((g) => g.trim().toLowerCase());
  return new Set(WRITE_GROUP_NAMES.filter((g) => wanted.includes(g)));
}

// Thrown whenever a write is refused. The message is safe to show Claude (never contains secrets).
export class WriteRefused extends Error {}

export type Method = "GET" | "PUT" | "POST" | "DELETE" | "PATCH";

// One write request. `path` is relative to https://intervals.icu/api/v1, e.g. "athlete/i123/sport-settings/Ride".
export interface WriteRequest {
  method: Method;
  path: string;
  query?: Record<string, string | boolean | number>;
  // One object, or (only for an endpoint marked bodyIsList, the weekly plan's bulk create) a list of objects.
  body?: Record<string, unknown> | Record<string, unknown>[];
  // Which group's allowlist entry to use when two entries share a path (the single-event PUT and DELETE exist for "calendar" and
  // "plan"). Omitted = the first entry that matches. It can only NARROW the choice: the entry's own group must still be on.
  group?: WriteGroup;
}

// ---------------------------------------------------------------------------------------------
// 1. THE BAN LIST. Checked FIRST. Each rule returns a reason when the request is banned.
//    (Tests prove each one throws.)
// ---------------------------------------------------------------------------------------------
// Wellness fields the athlete may describe in conversation. Anything else in wellness is a DEVICE field
// (weight, HRV, resting HR, sleep, steps...) and is banned: devices own device data.
export const WELLNESS_ALLOWED_FIELDS = ["soreness", "fatigue", "stress", "mood", "motivation", "injury", "comments"] as const;

function banReason(method: Method, path: string, body?: Record<string, unknown> | Record<string, unknown>[]): string | undefined {
  const p = path.toLowerCase();
  if (method === "GET") return undefined;
  if (/(^|\/)activity\//.test(p) && method === "DELETE") return "deleting an activity is banned";
  if (/(^|\/)activities(\/|$)/.test(p) && method === "DELETE") return "deleting activities is banned";
  if (/^athlete\/[^/]+\/events$/.test(p) && (method === "DELETE" || method === "PUT")) {
    return "range delete / range update of calendar events is banned";
  }
  if (/(^|\/)events\/bulk-delete$/.test(p)) return "bulk-delete of events is banned";
  // sport-settings: the only thing ever allowed is a PUT to ONE sport (see the allowlist). Everything else is banned.
  if (/(^|\/)sport-settings\/?$/.test(p)) return "writing to the whole sport-settings list (multi-PUT or POST) is banned";
  if (/(^|\/)sport-settings\//.test(p) && (method === "DELETE" || method === "POST")) {
    return "deleting or creating sport settings is banned";
  }
  if (p.includes("mark-done")) return "mark-done is banned";
  if (p.includes("apply-plan")) return "apply-plan is banned";
  if (/(^|\/)wellness(\/|$)/.test(p)) {
    if (method === "DELETE") return "deleting wellness records is banned";
    const device = Object.keys(body ?? {}).filter((k) => !(WELLNESS_ALLOWED_FIELDS as readonly string[]).includes(k));
    if (device.length > 0) return `wellness device fields are banned (${device.join(", ")})`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// 2. THE ALLOWLIST. Each entry = one method + endpoint shape, its group, its allowed body fields and query.
//    THIS RELEASE: ONLY the single-sport sport-settings PUT (group "thresholds").
//    LATER RELEASES add (each with its own field list): events (calendar/plan), activity PUT (notes),
//    activity messages (notes), wellness PUT (wellness). They are deliberately NOT here yet.
// ---------------------------------------------------------------------------------------------
export interface AllowedWrite {
  name: string;
  group: WriteGroup;
  method: Method;
  // Matches the path (relative to /api/v1). Capture group 1 must be the athlete id.
  path: RegExp;
  // Body keys that may be sent. Any other key throws.
  fields: readonly string[];
  // Query parameters that may be sent. Any other throws.
  query: readonly string[];
  // False when capture group 1 is NOT the athlete id (activity endpoints: it is the activity id). The tool then
  // checks the activity belongs to the athlete (icu_athlete_id) before writing. Default true.
  athleteInPath?: boolean;
  // True for a request that must carry NO body (a single-event DELETE).
  noBody?: boolean;
  // True when the body is a LIST of objects (at most MAX_SESSIONS). Every item is checked against `fields` and `checkBody`.
  bodyIsList?: boolean;
  // Optional extra check of the body values (and the query); returns a problem text or undefined.
  checkBody?: (body: Record<string, unknown>, query: Record<string, string | boolean | number>) => string | undefined;
}

// ---------------------------------------------------------------------------------------------
// CALENDAR EVENTS (issue #55, group "calendar"). Only these categories may ever be written. WORKOUT and PLAN are not
// here on purpose: planned sessions belong to the weekly-plan group, which is a separate switch.
// ---------------------------------------------------------------------------------------------
export const CALENDAR_WRITE_CATEGORIES = CALENDAR_CATEGORIES; // SICK, INJURED, HOLIDAY, NOTE, RACE_A/B/C (+ nothing else)
// UNDO LOG STORE: CONFIRMED live (2 Dec 2026) that KV list/get lag by up to about a minute ("No recent write to undo" straight
// after two writes), so the log is a SQLite-backed Durable Object (UndoLog, undolog.ts), which is strongly consistent. No `undo:`
// KV keys are written or read any more; old KV entries were test data that is already undone, so nothing was migrated.
// NO `uid`: CONFIRMED live (2 Dec 2026) that Intervals replaces a uid we send with its own UUID, so identity is external_id + tag.
// A body with a `uid` key is refused (it is not on this list).
export const CALENDAR_WRITE_FIELDS = ["category", "start_date_local", "end_date_local", "name", "description", "external_id", "tags", "type"] as const;
// Sport type for a calendar entry (Event.type in the OpenAPI spec). REQUIRED by the tool for races (a race without one got HTTP 422 live).
export const CALENDAR_SPORT_TYPES = ["Ride", "VirtualRide", "GravelRide", "MountainBikeRide", "Run", "VirtualRun", "TrailRun"] as const;
const LOCAL_MIDNIGHT = /^\d{4}-\d{2}-\d{2}T00:00:00$/;
const GMAN_KEY = /^gman-[a-z0-9][a-z0-9-]{0,78}$/;

// Ownership check (external_id prefix "gman-" AND tag "g-man"; the uid is ignored): defined in calendar.ts, re-exported here for the write tools.
export { isGmanOwned };

// Body rules for one calendar event (a create or an update by id). The query rule for a create is added below.
const calendarBodyCheck = (body: Record<string, unknown>) => {
  if ("uid" in body) return "uid must not be sent (Intervals assigns its own); identity is external_id plus the g-man tag";
  if (!(CALENDAR_WRITE_CATEGORIES as readonly string[]).includes(body.category as string)) {
    return `category must be one of ${CALENDAR_WRITE_CATEGORIES.join(", ")} (WORKOUT and PLAN are never written)`;
  }
  if (typeof body.start_date_local !== "string" || !LOCAL_MIDNIGHT.test(body.start_date_local)) return "start_date_local must look like 2026-12-05T00:00:00";
  if (body.end_date_local !== undefined && (typeof body.end_date_local !== "string" || !LOCAL_MIDNIGHT.test(body.end_date_local) || body.end_date_local < body.start_date_local)) {
    return "end_date_local must look like 2026-12-07T00:00:00 and not be before the start";
  }
  if (typeof body.name !== "string" || body.name.trim() === "" || body.name.length > 100) return "name must be 1 to 100 characters";
  if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 1000)) return "description must be text of at most 1000 characters";
  if (body.type !== undefined && !(CALENDAR_SPORT_TYPES as readonly string[]).includes(body.type as string)) return `type must be one of ${CALENDAR_SPORT_TYPES.join(", ")}`;
  if (typeof body.external_id !== "string" || !GMAN_KEY.test(body.external_id)) return `external_id must start with "${GMAN_PREFIX}" (lower-case letters, digits, dashes)`;
  if (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === "string") || !body.tags.includes(GMAN_TAG)) return `tags must include "${GMAN_TAG}"`;
  return undefined;
};

const calendarCreateCheck = (body: Record<string, unknown>, query: Record<string, string | boolean | number>) => {
  // The spec REQUIRES the query; false = "never match on uid" (our own upsert is a lookup by external_id, then a PUT by id).
  if (query.upsertOnUid !== false) return "upsertOnUid must be false";
  return calendarBodyCheck(body);
};

// Threshold values must be whole, positive numbers (watts or bpm).
const wholePositive = (body: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(body)) {
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0 || v > 10000) return `${k} must be a whole positive number`;
  }
  return undefined;
};

export const SPORT_SETTINGS_WRITE_FIELDS = ["ftp", "indoor_ftp", "lthr", "max_hr"] as const;
export const THRESHOLD_SPORTS = ["Ride", "VirtualRide", "Run"] as const;

// ---------------------------------------------------------------------------------------------
// ACTIVITY NOTES AND FEEDBACK (issue #63, group "notes"). Activity ids are letters and digits (e.g. "i12345678").
// SCALES ARE UNCONFIRMED (to be read back from real data before the group is switched on): RPE is assumed 1 to 10,
// feel 1 to 5 (the Intervals.icu screen), and which end of feel is "good" is NOT known. `null` is allowed only so undo
// can put back "not set".
// ---------------------------------------------------------------------------------------------
export const ACTIVITY_FEEDBACK_FIELDS = ["icu_rpe", "feel", "tags"] as const;
export const RPE_RANGE = { min: 1, max: 10 } as const;
export const FEEL_RANGE = { min: 1, max: 5 } as const;
// CONFIRMED live (2 Dec 2026): the athlete set Feel "Good" by hand and intervals.icu stored feel = 2. The Intervals.icu screen
// offers five words, best first, so 1 = Strong ... 5 = Weak (a LOW number is GOOD). RPE: whole numbers 1 to 10 (stored 9 for 9).
export const FEEL_WORDS = ["strong", "good", "normal", "poor", "weak"] as const;
export type FeelWord = (typeof FEEL_WORDS)[number];
export const feelNumber = (w: FeelWord): number => FEEL_WORDS.indexOf(w) + 1;
export const feelWord = (n: unknown): FeelWord | undefined =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 5 ? FEEL_WORDS[n - 1] : undefined;
export const MAX_NOTE_CHARS = 2000;
const inRange = (v: unknown, r: { min: number; max: number }) => v === null || (typeof v === "number" && Number.isInteger(v) && v >= r.min && v <= r.max);

const activityFeedbackCheck = (body: Record<string, unknown>) => {
  if ("icu_rpe" in body && !inRange(body.icu_rpe, RPE_RANGE)) return `icu_rpe must be a whole number from ${RPE_RANGE.min} to ${RPE_RANGE.max}`;
  if ("feel" in body && !inRange(body.feel, FEEL_RANGE)) return `feel must be a whole number from ${FEEL_RANGE.min} to ${FEEL_RANGE.max}`;
  if ("tags" in body) {
    const t = body.tags;
    if (!Array.isArray(t) || t.length > 50 || !t.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= 50)) return "tags must be a list of up to 50 short text tags";
  }
  return undefined;
};

// ---------------------------------------------------------------------------------------------
// WEEKLY PLAN (issue #56, group "plan"). A planned session is a WORKOUT (anchor session) or a NOTE (bonus / optional
// session) in the current ISO week, with external_id gman-<ISO week>-<day>-<slug> and the tag g-man (no uid).
// The checks below are the last line of defence: they run for every item of a bulk create and for every single-event PUT.
// "Current week" itself needs the clock, so the tools check that; here the external_id must agree with the date it sits on.
// A description is plain text, plus (WORKOUT only) a step block the Worker rendered from structured steps (#76). workout_doc and file_contents are never allowed.
// ---------------------------------------------------------------------------------------------
export const PLAN_WRITE_FIELDS = ["category", "start_date_local", "name", "description", "external_id", "tags", "type", "moving_time", "indoor"] as const;
export const PLAN_TYPES = ["Ride", "VirtualRide", "Run", "WeightTraining"] as const;
export const PLAN_MIN_SECS = 5 * 60;
export const PLAN_MAX_SECS = 8 * 60 * 60;

// New sessions are written at local midnight; an existing one may carry a time the athlete set by hand, which an update keeps.
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

function planEventCheck(body: Record<string, unknown>): string | undefined {
  if ("uid" in body) return "uid must not be sent (Intervals assigns its own); identity is external_id plus the g-man tag";
  if (body.category !== "WORKOUT" && body.category !== "NOTE") return "category must be WORKOUT (anchor session) or NOTE (bonus session)";
  if (typeof body.start_date_local !== "string" || !LOCAL_DATETIME.test(body.start_date_local)) return "start_date_local must look like 2026-12-05T00:00:00";
  const parsed = parsePlanKey(body.external_id);
  if (!parsed) return `external_id must look like ${GMAN_PREFIX}2026W49-thu-ftp-test (week, day, slug)`;
  if (parsed.date !== body.start_date_local.slice(0, 10)) return "the day and week in the external_id must match start_date_local";
  if (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === "string") || !body.tags.includes(GMAN_TAG)) return `tags must include "${GMAN_TAG}"`;
  if (typeof body.name !== "string" || body.name.trim() === "" || body.name.length > 100) return "name must be 1 to 100 characters";
  if (body.description !== undefined) {
    if (typeof body.description !== "string") return "description must be text";
    // Plain text (max 1000), optionally followed by a step block that is made ONLY of lines the Worker writes (workoutsteps.ts), WORKOUT only.
    const problem = descriptionProblem(body.description, body.category);
    if (problem) return problem;
  }
  if (body.type !== undefined && !(PLAN_TYPES as readonly string[]).includes(body.type as string)) return `type must be one of ${PLAN_TYPES.join(", ")}`;
  if (body.category === "WORKOUT") {
    if (body.type === undefined) return "a WORKOUT needs a type";
    if (body.moving_time !== undefined && !(Number.isInteger(body.moving_time) && (body.moving_time as number) >= PLAN_MIN_SECS && (body.moving_time as number) <= PLAN_MAX_SECS)) {
      return "moving_time must be whole seconds from 300 to 28800";
    }
    if (body.indoor !== undefined && typeof body.indoor !== "boolean") return "indoor must be true or false";
  } else if (body.moving_time !== undefined || body.indoor !== undefined) {
    return "a NOTE carries no moving_time or indoor";
  }
  return undefined;
}

const planBulkCheck = (body: Record<string, unknown>, query: Record<string, string | boolean | number>) => {
  if (query.upsertOnUid !== false) return "upsertOnUid must be false";
  if (query.updatePlanApplied !== false) return "updatePlanApplied must be false";
  return planEventCheck(body);
};

// ---------------------------------------------------------------------------------------------
// SUBJECTIVE WELLNESS (issue #64, group "wellness"). Only the six subjective fields and the comments text may be sent;
// every device field (weight, restingHR, hrv, sleep*, steps, spO2, respiration...) is refused, twice: by the ban list above
// and by this entry's field list. The numbers must be whole and inside the (UNCONFIRMED) scale in wellnessscale.ts.
// `null` is accepted only so undo can put back "not set". The date window (today, up to 7 days back) needs the clock,
// so the tool checks that; here the path must be a real calendar date.
// ---------------------------------------------------------------------------------------------
export const MAX_WELLNESS_COMMENTS = 8000;
const wellnessCheck = (body: Record<string, unknown>) => {
  for (const f of SUBJECTIVE_FIELDS) {
    if (!(f in body)) continue;
    const v = body[f];
    if (v !== null && !(typeof v === "number" && Number.isInteger(v) && v >= SCALE_MIN && v <= SCALE_MAX)) {
      return `${f} must be a whole number from ${SCALE_MIN} to ${SCALE_MAX}`;
    }
  }
  if ("comments" in body) {
    const c = body.comments;
    if (c !== null && !(typeof c === "string" && c.trim() !== "" && c.length <= MAX_WELLNESS_COMMENTS)) {
      return `comments must be text of 1 to ${MAX_WELLNESS_COMMENTS} characters`;
    }
  }
  return undefined;
};

export const ALLOWED_WRITES: AllowedWrite[] = [
  {
    // Update ONE day's wellness record. The spec says only the fields provided are changed (operation updateWellness).
    name: "wellness (subjective fields and comments, one day)",
    group: "wellness",
    method: "PUT",
    path: /^athlete\/([^/]+)\/wellness\/(\d{4}-\d{2}-\d{2})$/,
    fields: WELLNESS_ALLOWED_FIELDS,
    query: [],
    checkBody: wellnessCheck,
  },
  {
    // Create ONE calendar event. upsertOnUid is REQUIRED by the spec and must be false: we never rely on Intervals matching
    // anything. Updating an existing entry is a PUT by id (below). Never a list, never a range.
    name: "calendar event (create)",
    group: "calendar",
    method: "POST",
    path: /^athlete\/([^/]+)\/events$/,
    fields: CALENDAR_WRITE_FIELDS,
    query: ["upsertOnUid"],
    checkBody: calendarCreateCheck,
  },
  {
    // Delete exactly ONE event by its numeric id (used only by undo). `others` and `notBefore` (which would delete
    // neighbouring events) are not on the query list. The tool also checks the external_id prefix and tag BEFORE calling this.
    name: "calendar event (delete one)",
    group: "calendar",
    method: "DELETE",
    path: /^athlete\/([^/]+)\/events\/(\d+)$/,
    fields: [],
    query: [],
    noBody: true,
  },
  {
    // Create the week's NEW planned sessions in ONE call (upsertOnUid=false: changed sessions are PUT by id). Never apply-plan, never a range.
    name: "planned sessions (bulk create)",
    group: "plan",
    method: "POST",
    path: /^athlete\/([^/]+)\/events\/bulk$/,
    fields: PLAN_WRITE_FIELDS,
    query: ["upsertOnUid", "updatePlanApplied"],
    bodyIsList: true,
    checkBody: planBulkCheck,
  },
  {
    // Change ONE planned session by its numeric id. The tool sends the whole allowed record every time and has already
    // checked external_id prefix and tag on what is stored.
    name: "planned session (update one)",
    group: "plan",
    method: "PUT",
    path: /^athlete\/([^/]+)\/events\/(\d+)$/,
    fields: PLAN_WRITE_FIELDS,
    query: [],
    checkBody: (body) => planEventCheck(body),
  },
  {
    // Update ONE calendar event by its numeric id (our own upsert: look up by external_id, then PUT). It shares its path with the
    // plan PUT above, so callers pass `group: "calendar"` to pick this one. The tool has already checked external_id prefix and tag.
    name: "calendar event (update one)",
    group: "calendar",
    method: "PUT",
    path: /^athlete\/([^/]+)\/events\/(\d+)$/,
    fields: CALENDAR_WRITE_FIELDS,
    query: [],
    checkBody: (body) => calendarBodyCheck(body),
  },
  {
    // Delete exactly ONE planned session by numeric id (remove_planned_session and the undo of a plan write). No query:
    // `others` and `notBefore` could delete neighbouring events. The tool checks external_id prefix and tag BEFORE calling this.
    name: "planned session (delete one)",
    group: "plan",
    method: "DELETE",
    path: /^athlete\/([^/]+)\/events\/(\d+)$/,
    fields: [],
    query: [],
    noBody: true,
  },
  {
    // Post one comment on an activity. The API has NO delete for activity messages, so this can never be undone.
    name: "activity message (post)",
    group: "notes",
    method: "POST",
    path: /^activity\/([A-Za-z0-9]+)\/messages$/,
    athleteInPath: false,
    fields: ["content"],
    query: [],
    checkBody: (body) => (typeof body.content === "string" && body.content.trim() !== "" && body.content.length <= MAX_NOTE_CHARS ? undefined : `content must be text of 1 to ${MAX_NOTE_CHARS} characters`),
  },
  {
    // Update ONE activity's RPE, feel and tags. Nothing else on the activity can ever be sent.
    name: "activity feedback (rpe, feel, tags)",
    group: "notes",
    method: "PUT",
    path: /^activity\/([A-Za-z0-9]+)$/,
    athleteInPath: false,
    fields: ACTIVITY_FEEDBACK_FIELDS,
    query: [],
    checkBody: activityFeedbackCheck,
  },
  {
    name: "sport-settings (one sport)",
    group: "thresholds",
    method: "PUT",
    path: new RegExp(`^athlete/([^/]+)/sport-settings/(${THRESHOLD_SPORTS.join("|")})$`),
    fields: SPORT_SETTINGS_WRITE_FIELDS,
    query: ["recalcHrZones"],
    checkBody: wholePositive,
  },
];

// Tidy a path: no leading slash, no "api/v1/" prefix, no query string. Odd characters are refused outright
// so nothing can sneak past the pattern checks ("..", "//", encoded characters).
function normalisePath(raw: string): string {
  let p = raw.trim().replace(/^\/+/, "").replace(/^api\/v1\//, "");
  if (p.includes("?") || p.includes("#")) throw new WriteRefused("put query parameters in `query`, not in the path");
  if (p.includes("..") || p.includes("//") || p.includes("%") || p.includes("\\")) {
    throw new WriteRefused("path contains characters that are not allowed");
  }
  return p.replace(/\/+$/, "");
}

// Run checks 1 to 5. Returns the matching allowlist entry and the cleaned path, or THROWS WriteRefused.
// Dry runs call this too, so a dry run proves the real call would pass the same checks.
export function checkWrite(env: WriteEnv, req: WriteRequest): { entry: AllowedWrite; path: string } {
  const path = normalisePath(req.path);
  // 1. ban list
  const banned = banReason(req.method, path, req.body);
  if (banned) throw new WriteRefused(`refused: ${banned}`);
  // 2. allowlist
  if (req.method === "GET") throw new WriteRefused("refused: reads do not go through the write function");
  let entry: AllowedWrite | undefined;
  let match: RegExpMatchArray | null = null;
  for (const e of ALLOWED_WRITES) {
    if (e.method !== req.method || (req.group && e.group !== req.group)) continue;
    match = path.match(e.path);
    if (match) { entry = e; break; }
  }
  if (!entry || !match) throw new WriteRefused(`refused: ${req.method} ${path} is not on the write allowlist`);
  // Only the configured athlete.
  if (entry.athleteInPath !== false && match[1] !== env.INTERVALS_ATHLETE_ID) throw new WriteRefused("refused: wrong athlete id in the path");
  // 3. group switch (checked again here even though the tool is not registered when the group is off)
  if (!enabledGroups(env).has(entry.group)) throw new WriteRefused(`refused: write group "${entry.group}" is not enabled`);
  // 4. fields
  const rawBody = req.body ?? {};
  if (Array.isArray(rawBody) !== !!entry.bodyIsList) {
    throw new WriteRefused(`refused: ${entry.name} ${entry.bodyIsList ? "needs a list of items" : "takes a single object, not a list"}`);
  }
  const items: Record<string, unknown>[] = Array.isArray(rawBody) ? rawBody : [rawBody];
  if (entry.bodyIsList && (items.length === 0 || items.length > MAX_SESSIONS)) {
    throw new WriteRefused(`refused: ${entry.name} takes 1 to ${MAX_SESSIONS} items`);
  }
  // 5. query is checked before the value rules, which may look at it
  const extraQ = Object.keys(req.query ?? {}).filter((k) => !entry!.query.includes(k));
  if (extraQ.length > 0) throw new WriteRefused(`refused: query parameter(s) not allowed: ${extraQ.join(", ")}`);
  for (const body of items) {
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new WriteRefused("refused: every item must be an object");
    const keys = Object.keys(body);
    if (entry.noBody) {
      if (keys.length > 0) throw new WriteRefused(`refused: ${entry.name} takes no body`);
    } else if (keys.length === 0) throw new WriteRefused("refused: empty body");
    const extra = keys.filter((k) => !entry!.fields.includes(k));
    if (extra.length > 0) throw new WriteRefused(`refused: field(s) not allowed for ${entry.name}: ${extra.join(", ")}`);
    const bad = entry.checkBody?.(body, req.query ?? {});
    if (bad) throw new WriteRefused(`refused: ${bad}`);
  }
  if (entry.bodyIsList) {
    const keys = items.map((b) => b.external_id);
    if (new Set(keys).size !== keys.length) throw new WriteRefused("refused: the same external_id appears twice in one request");
  }
  return { entry, path };
}

// The exact request as it would be sent (path, query, body). Contains no secrets (the key is added only when sending).
export function describeRequest(req: WriteRequest, path: string) {
  const q = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(v)])).toString();
  return { method: req.method, path: `/api/v1/${path}${q ? "?" + q : ""}`, body: req.body };
}

// A shared way to return a tool result: structured data plus the same data as text.
export const asResult = (data: Record<string, unknown>) => ({
  structuredContent: data,
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

// THE gate. Checks everything, then sends. Throws WriteRefused (rule broken) or IntervalsError (intervals.icu said no).
export async function guardedWrite(
  env: WriteEnv,
  req: WriteRequest,
  fetchFn: FetchFn = (input, init) => fetch(input, init),
): Promise<any> {
  const { path } = checkWrite(env, req);
  const q = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(v)])).toString();
  const res = await timedFetch(fetchFn, `${BASE}/${path}${q ? "?" + q : ""}`, {
    method: req.method,
    headers: authHeaders(env),
    body: req.body === undefined ? undefined : JSON.stringify(req.body),
  }, WRITE_TIMEOUT_MS, "intervals.icu did not answer within 20 s; the change may or may not have been made");
  if (!res.ok) throw await errorFromResponse(res, env);
  try { return await res.json(); } catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------
// TIERS. Declared per write tool in code.
//   "confirm": the athlete says yes first, after a dry run.   "tell": write, then tell the athlete (and say if it can be undone).
// ---------------------------------------------------------------------------------------------
export type Tier = "confirm" | "tell";

// ---------------------------------------------------------------------------------------------
// UNDO LOG (a SQLite-backed Durable Object, class UndoLog in undolog.ts; entries kept about 30 days).
// One log write per REAL write. Never on reads, dry runs or "no change" answers. Strongly consistent, unlike KV.
// ---------------------------------------------------------------------------------------------
export const UNDO_TTL_SECONDS = 30 * 24 * 60 * 60;
export const UNDO_LATEST_LIMIT = 25; // only the newest few are ever needed

// What the Durable Object offers (called over RPC). The test fake offers the same five methods.
export interface UndoLogApi {
  put(key: string, entry: UndoEntry): Promise<void>;
  get(key: string): Promise<UndoEntry | null>;
  update(key: string, entry: UndoEntry): Promise<void>;
  delete(key: string): Promise<void>;
  // Newest first. Entries that are already undone or older than 30 days are left out.
  latest(limit: number): Promise<{ key: string; entry: UndoEntry }[]>;
}
// The part of a DurableObjectNamespace we use (a loose shape, so the real namespace and the test fake both fit).
export interface UndoLogNamespace {
  idFromName(name: string): any;
  get(id: any): any;
}
export const UNDO_LOG_NAME = "undo"; // a single instance holds the whole log

// The log, or a refusal when the binding is missing (so no write tool can ever write without a log).
export function undoLogOf(env: WriteEnv): UndoLogApi {
  const ns = env.UNDO_LOG;
  if (!ns) throw new WriteRefused("refused: the undo log is not available, so nothing was written");
  return ns.get(ns.idFromName(UNDO_LOG_NAME)) as UndoLogApi;
}

export interface UndoEntry {
  tool: string;
  time: string; // ISO time of the write
  group: WriteGroup;
  // The endpoint that was written (what undo sends again).
  endpoint: { method: Method; path: string; query?: Record<string, string | boolean | number> };
  previous: Record<string, unknown>; // old values of ONLY the fields that changed
  new: Record<string, unknown>; // the values we wrote
  before_record?: unknown; // the FULL record before the write, so a human can repair anything unexpected
  // Intervals' own event ids, added AFTER the write succeeded (the log is written before the write, so it cannot hold them
  // at first). Undo uses these; entries without them (older ones) fall back to a lookup by external_id.
  result_ids?: { event_id?: number; keys?: Record<string, number> };
  undoable: boolean;
  undone_at?: string; // set once undo_last_write has reversed it
  // "unknown" = the request was sent but we never got a clear answer (timeout, network failure), so the change may or may not
  // have happened. The entry is kept so undo_last_write can reverse it if it did.
  outcome?: "unknown";
}

// Keys sort by time, so the newest entry has the biggest key.
export function newUndoKey(now: Date): string {
  return `${now.toISOString()}-${Math.random().toString(36).slice(2, 6)}`;
}

// Save an entry. If it cannot be saved the caller must write NOTHING.
export async function putUndo(env: WriteEnv, key: string, entry: UndoEntry): Promise<void> {
  const log = undoLogOf(env);
  try { await log.put(key, entry); } catch { throw new WriteRefused("refused: could not save the undo log, so nothing was written"); }
}

// Remove an entry again (the write failed). A failure here is harmless: the entry just stays.
export async function dropUndo(env: WriteEnv, key: string): Promise<void> {
  try { await undoLogOf(env).delete(key); } catch { /* the entry stays: harmless */ }
}

// The newest entries that are not undone yet, newest first.
export async function listUndo(env: WriteEnv): Promise<{ key: string; entry: UndoEntry }[]> {
  return undoLogOf(env).latest(UNDO_LATEST_LIMIT);
}

// Mark an entry as undone, so the next undo goes one step further back. Log only: a failure is ignored.
export async function markUndone(env: WriteEnv, key: string, entry: UndoEntry, now: Date): Promise<void> {
  try { await undoLogOf(env).update(key, { ...entry, undone_at: now.toISOString() }); } catch { /* log only */ }
}

// Thrown by a multi-step write when some steps are DONE and the rest are not (a definite outcome, not an unclear one).
// logThenWrite keeps the undo entry for it and rethrows it unchanged.
export class PartialUndo extends Error {}

// Did this failure prove that nothing was changed? Only an error status from intervals.icu (IntervalsError) or our own guard
// (WriteRefused) does. Anything else (timeout, network failure, an unreadable answer) leaves it open: the write MAY have happened.
export const provedNotWritten = (err: unknown) => err instanceof IntervalsError || err instanceof WriteRefused;

// The read tool that shows the current state of what each group of writes changes.
const READ_TOOL: Record<WriteGroup, string> = {
  thresholds: "get_snapshot", calendar: "get_calendar", plan: "get_calendar or get_weekly_summary", notes: "get_activity", wellness: "get_snapshot",
};

// A write failed in a way that does not prove nothing was changed: keep its undo entry, mark it outcome "unknown", and throw an
// error that tells the caller to check before retrying. `what` is a short noun phrase ("the removal", "the undo"); it is capitalised
// and followed by "may or may not have gone through".
export async function keepUnknownWrite(env: WriteEnv, key: string, entry: UndoEntry, what: string, cause: unknown): Promise<never> {
  try { await undoLogOf(env).update(key, { ...entry, outcome: "unknown" }); } catch { /* the entry was saved before the write: it stays */ }
  const reason = cause instanceof Error && cause.message ? cause.message : "no clear answer";
  const reverse = entry.tool === "undo_last_write"
    ? "run undo_last_write again if it did not happen (steps already done are skipped)."
    : entry.undoable ? "undo_last_write can reverse it if it did happen." : "it cannot be undone, so only a follow-up change can correct it if it did happen.";
  throw new Error(`${what.charAt(0).toUpperCase()}${what.slice(1)} may or may not have gone through (${reason}). Check with ${READ_TOOL[entry.group]} before retrying; ${reverse}`);
}

// THE SAFE ORDER for one real write, shared by every tool that writes an event:
//   1. save the undo record FIRST (if it cannot be saved, NOTHING is written),
//   2. send the write (`send` must go through guardedWrite),
//   3. if intervals.icu refuses, remove the undo record again and say "nothing was changed". If the outcome is unclear (timeout,
//      network failure), KEEP the record, mark it outcome "unknown" and say the change may have been made (keepUnknownWrite).
//   4. optional `afterWrite(result)` returns the event ids Intervals gave back; they are stored in the SAME undo entry. If that
//      second save fails the write still counts as done (undo then falls back to a lookup by external_id).
// `refusedText` finishes the sentence "intervals.icu refused <refusedText> (status 4xx); nothing was changed".
// `wording` lets a tool keep its own text: `unknownText` replaces refusedText in the "may or may not have gone through" message,
// and `refusedEnd` replaces "nothing was changed" at the end of the refusal message.
export async function logThenWrite<T>(
  env: WriteEnv, now: Date, entry: UndoEntry, send: () => Promise<T>, refusedText: string,
  afterWrite?: (result: T) => UndoEntry["result_ids"],
  wording: { unknownText?: string; refusedEnd?: string } = {},
): Promise<T> {
  const unknownText = wording.unknownText ?? refusedText;
  const key = newUndoKey(now);
  await putUndo(env, key, entry); // throws WriteRefused when the log is missing or cannot be saved: nothing is written then
  let result: T;
  try {
    result = await send();
  } catch (err) {
    if (err instanceof PartialUndo) { await keepUnknownWrite(env, key, entry, unknownText, err).catch(() => undefined); throw err; }
    if (!provedNotWritten(err)) return keepUnknownWrite(env, key, entry, unknownText, err);
    await dropUndo(env, key);
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused ${refusedText} (${err.statusText}); ${wording.refusedEnd ?? "nothing was changed"}`);
    throw err;
  }
  if (afterWrite) {
    try {
      const ids = afterWrite(result);
      if (ids) await undoLogOf(env).update(key, { ...entry, result_ids: ids });
    } catch { /* the write is done; undo will look the event up by its external_id instead */ }
  }
  return result;
}
