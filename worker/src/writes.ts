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
import { BASE, IntervalsError, authHeaders, type FetchFn, type IntervalsEnv } from "./intervals";
import { CALENDAR_CATEGORIES, GMAN_PREFIX, GMAN_TAG } from "./calendar";

// ---------------------------------------------------------------------------------------------
// GROUPS (per-group switches). WRITE_GROUPS in wrangler.toml is a comma list of these. It ships EMPTY.
// ---------------------------------------------------------------------------------------------
export const WRITE_GROUP_NAMES = ["thresholds", "calendar", "notes", "plan", "wellness"] as const;
export type WriteGroup = (typeof WRITE_GROUP_NAMES)[number];

// What the write code needs from the Worker environment.
export interface WriteEnv extends IntervalsEnv {
  // Comma list, e.g. "thresholds" or "calendar,notes". Empty or missing = no write tool exists at all.
  WRITE_GROUPS?: string;
  // The existing KV namespace; the undo log lives in it under the prefix "undo:".
  OAUTH_KV?: KVNamespace;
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
  body?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// 1. THE BAN LIST. Checked FIRST. Each rule returns a reason when the request is banned.
//    (Tests prove each one throws.)
// ---------------------------------------------------------------------------------------------
// Wellness fields the athlete may describe in conversation. Anything else in wellness is a DEVICE field
// (weight, HRV, resting HR, sleep, steps...) and is banned: devices own device data.
export const WELLNESS_ALLOWED_FIELDS = ["soreness", "fatigue", "stress", "mood", "motivation", "injury", "comments"] as const;

function banReason(method: Method, path: string, body?: Record<string, unknown>): string | undefined {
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
  // Optional extra check of the body values (and the query); returns a problem text or undefined.
  checkBody?: (body: Record<string, unknown>, query: Record<string, string | boolean | number>) => string | undefined;
}

// ---------------------------------------------------------------------------------------------
// CALENDAR EVENTS (issue #55, group "calendar"). Only these categories may ever be written. WORKOUT and PLAN are not
// here on purpose: planned sessions belong to the weekly-plan group, which is a separate switch.
// ---------------------------------------------------------------------------------------------
export const CALENDAR_WRITE_CATEGORIES = CALENDAR_CATEGORIES; // SICK, INJURED, HOLIDAY, NOTE, RACE_A/B/C (+ nothing else)
export const CALENDAR_WRITE_FIELDS = ["category", "start_date_local", "end_date_local", "name", "description", "uid", "external_id", "tags"] as const;
const LOCAL_MIDNIGHT = /^\d{4}-\d{2}-\d{2}T00:00:00$/;
const GMAN_UID = /^gman-[a-z0-9][a-z0-9-]{0,78}$/;

// The Worker owns an event only if its uid starts with "gman-" AND it carries the tag "g-man" (two checks, agreed 1 Dec).
export function isGmanOwned(e: any): boolean {
  return typeof e?.uid === "string" && e.uid.startsWith(GMAN_PREFIX) && Array.isArray(e?.tags) && e.tags.includes(GMAN_TAG);
}

const calendarEventCheck = (body: Record<string, unknown>, query: Record<string, string | boolean | number>) => {
  if (query.upsertOnUid !== true) return "upsertOnUid must be true";
  if (!(CALENDAR_WRITE_CATEGORIES as readonly string[]).includes(body.category as string)) {
    return `category must be one of ${CALENDAR_WRITE_CATEGORIES.join(", ")} (WORKOUT and PLAN are never written)`;
  }
  if (typeof body.start_date_local !== "string" || !LOCAL_MIDNIGHT.test(body.start_date_local)) return "start_date_local must look like 2026-12-05T00:00:00";
  if (body.end_date_local !== undefined && (typeof body.end_date_local !== "string" || !LOCAL_MIDNIGHT.test(body.end_date_local) || body.end_date_local < body.start_date_local)) {
    return "end_date_local must look like 2026-12-07T00:00:00 and not be before the start";
  }
  if (typeof body.name !== "string" || body.name.trim() === "" || body.name.length > 100) return "name must be 1 to 100 characters";
  if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 1000)) return "description must be text of at most 1000 characters";
  if (typeof body.uid !== "string" || !GMAN_UID.test(body.uid)) return `uid must start with "${GMAN_PREFIX}" (lower-case letters, digits, dashes)`;
  if (body.external_id !== body.uid) return "external_id must equal uid";
  if (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === "string") || !body.tags.includes(GMAN_TAG)) return `tags must include "${GMAN_TAG}"`;
  return undefined;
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

export const ALLOWED_WRITES: AllowedWrite[] = [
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
    // Create one calendar event, or update the one that has the same uid (upsert). Never a list, never a range.
    name: "calendar event (create / upsert on uid)",
    group: "calendar",
    method: "POST",
    path: /^athlete\/([^/]+)\/events$/,
    fields: CALENDAR_WRITE_FIELDS,
    query: ["upsertOnUid"],
    checkBody: calendarEventCheck,
  },
  {
    // Delete exactly ONE event by its numeric id (used only by undo). `others` and `notBefore` (which would delete
    // neighbouring events) are not on the query list. The tool also checks the uid prefix and tag BEFORE calling this.
    name: "calendar event (delete one)",
    group: "calendar",
    method: "DELETE",
    path: /^athlete\/([^/]+)\/events\/(\d+)$/,
    fields: [],
    query: [],
    noBody: true,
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
    if (e.method !== req.method) continue;
    match = path.match(e.path);
    if (match) { entry = e; break; }
  }
  if (!entry || !match) throw new WriteRefused(`refused: ${req.method} ${path} is not on the write allowlist`);
  // Only the configured athlete.
  if (entry.athleteInPath !== false && match[1] !== env.INTERVALS_ATHLETE_ID) throw new WriteRefused("refused: wrong athlete id in the path");
  // 3. group switch (checked again here even though the tool is not registered when the group is off)
  if (!enabledGroups(env).has(entry.group)) throw new WriteRefused(`refused: write group "${entry.group}" is not enabled`);
  // 4. fields
  const body = req.body ?? {};
  const keys = Object.keys(body);
  if (entry.noBody) {
    if (keys.length > 0) throw new WriteRefused(`refused: ${entry.name} takes no body`);
  } else if (keys.length === 0) throw new WriteRefused("refused: empty body");
  const extra = keys.filter((k) => !entry!.fields.includes(k));
  if (extra.length > 0) throw new WriteRefused(`refused: field(s) not allowed for ${entry.name}: ${extra.join(", ")}`);
  // 5. query (checked before the value rules, which may look at it)
  const extraQ = Object.keys(req.query ?? {}).filter((k) => !entry!.query.includes(k));
  if (extraQ.length > 0) throw new WriteRefused(`refused: query parameter(s) not allowed: ${extraQ.join(", ")}`);
  const bad = entry.checkBody?.(body, req.query ?? {});
  if (bad) throw new WriteRefused(`refused: ${bad}`);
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
  const res = await fetchFn(`${BASE}/${path}${q ? "?" + q : ""}`, {
    method: req.method,
    headers: authHeaders(env),
    body: req.body === undefined ? undefined : JSON.stringify(req.body),
  });
  if (!res.ok) throw new IntervalsError(res.status);
  try { return await res.json(); } catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------
// TIERS. Declared per write tool in code.
//   "confirm": the athlete says yes first, after a dry run.   "tell": write, then tell the athlete (and say if it can be undone).
// ---------------------------------------------------------------------------------------------
export type Tier = "confirm" | "tell";

// ---------------------------------------------------------------------------------------------
// UNDO LOG (existing OAUTH_KV, prefix "undo:", about 30 days). One KV write per REAL write. Never on reads or dry runs.
// ---------------------------------------------------------------------------------------------
export const UNDO_PREFIX = "undo:";
export const UNDO_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface UndoEntry {
  tool: string;
  time: string; // ISO time of the write
  group: WriteGroup;
  // The endpoint that was written (what undo sends again).
  endpoint: { method: Method; path: string; query?: Record<string, string | boolean | number> };
  previous: Record<string, unknown>; // old values of ONLY the fields that changed
  new: Record<string, unknown>; // the values we wrote
  before_record?: unknown; // the FULL record before the write, so a human can repair anything unexpected
  undoable: boolean;
  undone_at?: string; // set once undo_last_write has reversed it
}

// Keys sort by time, so the newest entry is the last key.
export function newUndoKey(now: Date): string {
  return `${UNDO_PREFIX}${now.toISOString()}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function putUndo(kv: KVNamespace, key: string, entry: UndoEntry): Promise<void> {
  await kv.put(key, JSON.stringify(entry), { expirationTtl: UNDO_TTL_SECONDS });
}

// All undo entries, newest first.
export async function listUndo(kv: KVNamespace): Promise<{ key: string; entry: UndoEntry }[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: UNDO_PREFIX, cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : (page as any).cursor;
  } while (cursor);
  keys.sort().reverse();
  keys.length = Math.min(keys.length, 25); // only the newest few are ever needed
  const out: { key: string; entry: UndoEntry }[] = [];
  for (const key of keys) {
    const raw = await kv.get(key);
    if (!raw) continue;
    try { out.push({ key, entry: JSON.parse(raw) as UndoEntry }); } catch { /* skip a damaged entry */ }
  }
  return out;
}
