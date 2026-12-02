// get_calendar (issue #52): the athlete's races, illness, injury, holidays and notes from the intervals.icu calendar,
// plus "the next race" for get_snapshot. READ ONLY: one GET, no KV. The answer is cached for 15 minutes in
// caches.default (so asking twice, or snapshot then calendar, costs nothing extra), and a failure is never cached.
//
// ENDPOINT (from docs/intervals-openapi.json, operation listEvents):
//   GET /api/v1/athlete/{id}/events?oldest=YYYY-MM-DD&newest=YYYY-MM-DD&category=RACE_A,RACE_B,...
//   (the path is `events{format}`; we use the plain JSON one, no extension.)
//
// WHAT WE NEVER RETURN: planned sessions (category WORKOUT) and training-plan entries (PLAN). They are not
// requested, and any that still arrive are dropped here as a second check.
//
// FIELD NAMES (OpenAPI `Event` schema; not yet seen in a live response, so all are ASSUMPTIONS until checked):
//   id, uid, external_id          - ids. CONFIRMED live (2 Dec 2026): Intervals replaces any uid we send with its own UUID,
//                                   so `uid` is OPAQUE and never relied on. Our identity is `external_id` (starts "gman-",
//                                   exposed as `key` in get_calendar) plus the tag "g-man". external_id and tags are kept.
//   category                      - one of the CATEGORIES below.
//   start_date_local              - local date-time text, e.g. "2026-12-12T00:00:00". The date is the first 10 characters.
//   end_date_local                - same shape, and EXCLUSIVE (CONFIRMED live, 2 Dec 2026): 2026-09-20T00:00:00 means the entry ends
//                                   at the START of 20 Sep, so its last day is 19 Sep. We add `last_day` (= end - 1 day) to show that.
//                                   Multi-day entries have it; CONFIRMED live: Intervals also sets it (start + 1 day)
//                                   on a single-day event we wrote without one.
//   name, description, type       - free text; `type` is the sport for races (e.g. Ride).
//   tags                          - list of strings. The Worker adds the tag "g-man" to what it writes.
import { type FetchFn, type IntervalsEnv, intervalsGet, shiftDate, todayFor } from "./intervals";

type CacheLike = Pick<Cache, "match" | "put"> | null;

// The only categories this feature asks for or shows. WORKOUT and PLAN are deliberately NOT here.
export const CALENDAR_CATEGORIES = ["RACE_A", "RACE_B", "RACE_C", "SICK", "INJURED", "HOLIDAY", "NOTE"] as const;
export const RACE_CATEGORIES = ["RACE_A", "RACE_B", "RACE_C"] as const;

export const DEFAULT_DAYS_BACK = 14;
export const DEFAULT_DAYS_AHEAD = 28;
export const MAX_DAYS_BACK = 365;
export const MAX_DAYS_AHEAD = 366;
// How far ahead get_snapshot looks for the next race.
export const NEXT_RACE_HORIZON_DAYS = 366;
const CACHE_SECONDS = 15 * 60;
const MAX_DESCRIPTION = 1000; // keeps one long pasted note from flooding the answer

// Events the Worker wrote carry an external_id starting with this, and the tag below (identity corrected 2 Dec 2026).
export const GMAN_PREFIX = "gman-";
export const GMAN_TAG = "g-man";

// "Flu / chest infection!" -> "flu-chest-infection". Plain lower-case letters, digits and dashes, at most 40 characters.
// Used to build the keys (external_id) of calendar entries and planned sessions.
export function slugify(name: string): string {
  const s = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s || "entry";
}

// The Worker owns an event only if its external_id (our "key") starts with "gman-" AND it carries the tag "g-man"
// (two checks). The uid is ignored: Intervals replaces it with its own UUID. (Shared by the read and write side.)
export function isGmanOwned(e: any): boolean {
  return typeof e?.external_id === "string" && e.external_id.startsWith(GMAN_PREFIX) && Array.isArray(e?.tags) && e.tags.includes(GMAN_TAG);
}

export interface CalendarEvent {
  id?: number | string;
  uid?: string; // Intervals' own opaque id (a UUID): shown, never relied on
  external_id?: string;
  key?: string; // = external_id, our identity ("gman-..." for entries the Worker wrote)
  category: string;
  start_date_local: string;
  end_date_local?: string;
  // The LAST day the entry covers (YYYY-MM-DD) = end_date_local minus 1 day, because end_date_local is exclusive. Only when end_date_local is present.
  last_day?: string;
  name?: string;
  description?: string;
  type?: string;
  tags: string[];
  // true when external_id starts with "gman-" AND the tag "g-man" is present: an entry the Worker created.
  gman_owned: boolean;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

// One raw intervals.icu event in our shape. Returns undefined for anything we must not show (other categories).
export function mapEvent(e: any): CalendarEvent | undefined {
  if (!e || typeof e !== "object" || !(CALENDAR_CATEGORIES as readonly string[]).includes(e.category)) return undefined;
  const start = text(e.start_date_local);
  if (!start) return undefined;
  const tags: string[] = Array.isArray(e.tags) ? e.tags.filter((t: unknown): t is string => typeof t === "string") : [];
  const uid = text(e.uid);
  const external_id = text(e.external_id);
  const description = text(e.description);
  const end = text(e.end_date_local);
  const endDay = end?.slice(0, 10);
  const last_day = endDay && /^\d{4}-\d{2}-\d{2}$/.test(endDay) ? shiftDate(endDay, -1) : undefined;
  return {
    id: e.id ?? undefined,
    uid,
    external_id,
    key: external_id,
    category: e.category,
    start_date_local: start,
    end_date_local: end,
    last_day,
    name: text(e.name),
    description: description && description.length > MAX_DESCRIPTION ? description.slice(0, MAX_DESCRIPTION) + "…" : description,
    type: text(e.type),
    tags,
    gman_owned: isGmanOwned({ external_id, tags }),
  };
}

// FORGETTING THE CACHE after a calendar write (add_calendar_event and its undo). Cached answers sit under many
// different addresses (one per date range), and the cache API cannot delete "all of them". So every address carries a
// "generation" word; a write stores a NEW word, and old answers are simply never looked up again (they expire on their
// own within 15 minutes). The word is kept for an hour, longer than any answer lives, so an old answer can't come back.
const generationKey = (env: IntervalsEnv) =>
  new Request(`https://calendar.cache.invalid/generation?athlete=${encodeURIComponent(env.INTERVALS_ATHLETE_ID)}`);

async function currentGeneration(env: IntervalsEnv, cache: CacheLike): Promise<string> {
  try {
    const hit = await cache?.match(generationKey(env));
    if (hit) return (await hit.text()) || "0";
  } catch { /* no cache: generation 0 */ }
  return "0";
}

// Never throws. Called by the calendar write tools after a real write.
export async function clearCalendarCache(
  env: IntervalsEnv, cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<void> {
  try {
    await cache?.put(generationKey(env), new Response(Math.random().toString(36).slice(2, 10), {
      headers: { "Cache-Control": "public, max-age=3600" },
    }));
  } catch { /* nothing cached, or no cache here: fine */ }
}

// Fetch + map + cache (success only). THROWS on an HTTP error or an odd answer: callers turn that into the flag.
async function fetchEvents(
  env: IntervalsEnv, oldest: string, newest: string, categories: readonly string[],
  fetchFn?: FetchFn, cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<CalendarEvent[]> {
  const cats = categories.join(",");
  const gen = await currentGeneration(env, cache);
  const key = new Request(
    `https://calendar.cache.invalid/?athlete=${encodeURIComponent(env.INTERVALS_ATHLETE_ID)}&oldest=${oldest}&newest=${newest}&category=${cats}&gen=${gen}`,
  );
  try {
    const hit = await cache?.match(key);
    if (hit) return await hit.json();
  } catch { /* a broken cache just means we ask intervals.icu */ }

  const data = await intervalsGet(env, `events?oldest=${oldest}&newest=${newest}&category=${cats}`, fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  const events = data
    .map(mapEvent)
    .filter((e): e is CalendarEvent => !!e && categories.includes(e.category))
    .sort((a, b) => a.start_date_local.localeCompare(b.start_date_local));
  try {
    await cache?.put(key, new Response(JSON.stringify(events), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }));
  } catch { /* not cached this time: fine */ }
  return events;
}

const clampDays = (v: number | undefined, fallback: number, max: number) =>
  Math.min(Math.max(Math.floor(Number.isFinite(v as number) ? (v as number) : fallback), 0), max);

// The get_calendar tool. Never throws: on failure it returns { calendar_unavailable: true } (no events key,
// so "could not read" is never mistaken for "nothing there").
export async function getCalendar(
  env: IntervalsEnv,
  args: { days_back?: number; days_ahead?: number } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
  cache?: CacheLike,
) {
  const days_back = clampDays(args.days_back, DEFAULT_DAYS_BACK, MAX_DAYS_BACK);
  const days_ahead = clampDays(args.days_ahead, DEFAULT_DAYS_AHEAD, MAX_DAYS_AHEAD);
  const today = todayFor(env, now);
  const from = shiftDate(today, -days_back);
  const to = shiftDate(today, days_ahead);
  try {
    const events = await fetchEvents(env, from, to, CALENDAR_CATEGORIES, fetchFn, cache);
    return { from, to, days_back, days_ahead, count: events.length, events };
  } catch {
    return { from, to, days_back, days_ahead, calendar_unavailable: true as const };
  }
}

// Whole days between two YYYY-MM-DD dates (calendar maths, no daylight-saving surprises).
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// For get_snapshot: the next race from today on (today counts). Races only, A before B before C on the same day.
// Returns {} when no race is booked in the next year, { calendar_unavailable: true } when the call failed.
// One request, cached 15 minutes; never throws.
export async function getNextRace(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn, cache?: CacheLike) {
  const today = todayFor(env, now);
  try {
    const events = await fetchEvents(env, today, shiftDate(today, NEXT_RACE_HORIZON_DAYS), RACE_CATEGORIES, fetchFn, cache);
    const next = events
      .filter((e) => e.start_date_local.slice(0, 10) >= today)
      .sort((a, b) => a.start_date_local.slice(0, 10).localeCompare(b.start_date_local.slice(0, 10)) || a.category.localeCompare(b.category))[0];
    if (!next) return {};
    const date = next.start_date_local.slice(0, 10);
    const days_until = daysBetween(today, date);
    return { next_race: { name: next.name, date, category: next.category, days_until }, days_to_next_race: days_until };
  } catch {
    return { calendar_unavailable: true as const };
  }
}
