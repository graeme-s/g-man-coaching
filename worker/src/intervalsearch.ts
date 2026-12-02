// find_similar_efforts (issue #59, wish list item 11): list every activity that contains an interval of about a given length
// and intensity, newest first, so like-for-like efforts (e.g. every ~20-minute effort at threshold: FTP tests, The Grade,
// Spiral Summit) can be compared over time. Pairs with get_activity (best_efforts, include_intervals) for detail on one result.
//
// Read-only. ONE request to intervals.icu:
//   GET /athlete/{id}/activities/interval-search?minSecs=&maxSecs=&minIntensity=&maxIntensity=&limit=[&type=&minReps=&maxReps=]
// No KV. A good answer is cached for 1 hour in caches.default, keyed by every input. The tool never errors on an upstream
// problem: it answers { interval_search_unavailable: true } (and caches nothing). Bad inputs ARE an error (the caller asked wrongly).
import { type FetchFn, type IntervalsEnv, intervalsGet } from "./intervals";
import { findDuplicates } from "./duplicates";

export const DEFAULT_MIN_MINUTES = 18;
export const DEFAULT_MAX_MINUTES = 25;
export const DEFAULT_MIN_PCT_FTP = 90;
export const DEFAULT_MAX_PCT_FTP = 110;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;
export const MIN_MINUTES = 1;
export const MAX_MINUTES = 240;
export const MIN_PCT_FTP = 40;
export const MAX_PCT_FTP = 200;
export const SEARCH_TYPES = ["AUTO", "POWER", "HR", "PACE"] as const;
const CACHE_SECONDS = 60 * 60;

// ---------------------------------------------------------------------------------------------
// ENDPOINT AND FIELDS USED.
// CONFIRMED from docs/intervals-openapi.json (searchForIntervals): path `activities/interval-search`; query minSecs, maxSecs,
//   minIntensity, maxIntensity (all required, integers; "Min intensity percentage"), type (AUTO|POWER|HR|PACE), minReps,
//   maxReps, limit (default 30); "Activities returned most recent first"; the answer is an ARRAY of Activity.
// CONFIRMED Activity fields (names in the spec): id, start_date_local, name, type, icu_ftp, moving_time, average_heartrate.
// UNCONFIRMED (the spec does not say), please check against a live answer:
//   1. "Intensity percentage" is taken to be % of FTP (the wish list says threshold). Hence the friendly input min_pct_ftp.
//   2. Whether each returned Activity carries `icu_intervals` (the matching intervals, same shape as the Interval schema:
//      moving_time, average_watts, intensity, average_heartrate). If it does, they are shown (after a local re-check against the
//      asked length and intensity). If it does NOT, each row has no `intervals`, and `intervals_not_returned: true` is set:
//      use get_activity with include_intervals (or best_efforts) on the row you care about.
//   3. Interval.intensity is assumed to be the same percentage unit as the search's intensity.
//   4. Probable duplicates are checked ONLY among the returned rows, using whatever fields the rows have (source, stream_types
//      ...). If the search answer is a cut-down Activity, copies may go unflagged. No extra request is ever made for this.
// ---------------------------------------------------------------------------------------------
export const INTERVAL_SEARCH = {
  path: "activities/interval-search",
  intervals: "icu_intervals",
  id: "id",
  date: "start_date_local",
  name: "name",
  type: "type",
  ftp: "icu_ftp",
  secs: "moving_time",
  watts: "average_watts",
  intensity: "intensity",
  hr: "average_heartrate",
} as const;

export interface EffortInterval { duration_secs?: number; avg_watts?: number; intensity_pct?: number; avg_hr?: number }
export interface EffortRow {
  id: string; date?: string; name?: string; type?: string; ftp?: number;
  intervals?: EffortInterval[];
  probable_duplicate_of?: string; duplicate_reason?: string;
}
export interface SimilarEffortsResult {
  query: { min_minutes: number; max_minutes: number; min_pct_ftp: number; max_pct_ftp: number; type?: string; min_reps?: number; max_reps?: number; limit: number };
  efforts?: EffortRow[];
  intervals_not_returned?: true;
  attempts?: { query: string; status: number | string }[];
  interval_search_unavailable?: true;
}
export interface SimilarEffortsArgs {
  min_minutes?: number; max_minutes?: number; min_pct_ftp?: number; max_pct_ftp?: number;
  type?: string; min_reps?: number; max_reps?: number; limit?: number;
}

type CacheLike = Pick<Cache, "match" | "put"> | null;

const num = (v: any): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// Checks the inputs and fills in the defaults. Throws a plain Error (shown to Claude) when something is off.
export function cleanArgs(a: SimilarEffortsArgs) {
  const minM = a.min_minutes ?? DEFAULT_MIN_MINUTES;
  const maxM = a.max_minutes ?? DEFAULT_MAX_MINUTES;
  const minP = a.min_pct_ftp ?? DEFAULT_MIN_PCT_FTP;
  const maxP = a.max_pct_ftp ?? DEFAULT_MAX_PCT_FTP;
  const limit = a.limit ?? DEFAULT_LIMIT;
  for (const m of [minM, maxM]) if (!(m >= MIN_MINUTES && m <= MAX_MINUTES)) throw new Error(`minutes must be between ${MIN_MINUTES} and ${MAX_MINUTES}`);
  for (const p of [minP, maxP]) if (!(p >= MIN_PCT_FTP && p <= MAX_PCT_FTP)) throw new Error(`% of FTP must be between ${MIN_PCT_FTP} and ${MAX_PCT_FTP}`);
  if (minM > maxM) throw new Error("min_minutes must not be above max_minutes");
  if (minP > maxP) throw new Error("min_pct_ftp must not be above max_pct_ftp");
  if (a.type !== undefined && !(SEARCH_TYPES as readonly string[]).includes(a.type)) throw new Error(`type must be one of ${SEARCH_TYPES.join(", ")}`);
  if (a.min_reps !== undefined && a.max_reps !== undefined && a.min_reps > a.max_reps) throw new Error("min_reps must not be above max_reps");
  if (!(limit >= 1)) throw new Error("limit must be at least 1");
  return {
    min_minutes: minM, max_minutes: maxM, min_pct_ftp: minP, max_pct_ftp: maxP,
    ...(a.type !== undefined ? { type: a.type } : {}),
    ...(a.min_reps !== undefined ? { min_reps: a.min_reps } : {}),
    ...(a.max_reps !== undefined ? { max_reps: a.max_reps } : {}),
    limit: Math.min(Math.floor(limit), MAX_LIMIT),
  };
}

// Pure part: one Activity from the answer in, one row out. Intervals are re-checked locally against the asked range
// (an interval missing a number is kept: we cannot prove it does not match).
export function rowFromActivity(a: any, minSecs: number, maxSecs: number, minPct: number, maxPct: number): EffortRow | undefined {
  const id = a?.[INTERVAL_SEARCH.id];
  if (id === undefined || id === null || id === "") return undefined;
  const date = a?.[INTERVAL_SEARCH.date];
  const raw = a?.[INTERVAL_SEARCH.intervals];
  const intervals: EffortInterval[] | undefined = Array.isArray(raw)
    ? raw.filter((iv) => {
        const s = num(iv?.[INTERVAL_SEARCH.secs]);
        const p = num(iv?.[INTERVAL_SEARCH.intensity]);
        return (s === undefined || (s >= minSecs && s <= maxSecs)) && (p === undefined || (p >= minPct && p <= maxPct));
      }).map((iv) => ({
        ...(num(iv[INTERVAL_SEARCH.secs]) !== undefined ? { duration_secs: iv[INTERVAL_SEARCH.secs] } : {}),
        ...(num(iv[INTERVAL_SEARCH.watts]) !== undefined ? { avg_watts: iv[INTERVAL_SEARCH.watts] } : {}),
        ...(num(iv[INTERVAL_SEARCH.intensity]) !== undefined ? { intensity_pct: iv[INTERVAL_SEARCH.intensity] } : {}),
        ...(num(iv[INTERVAL_SEARCH.hr]) !== undefined ? { avg_hr: iv[INTERVAL_SEARCH.hr] } : {}),
      }))
    : undefined;
  return {
    id: String(id),
    ...(typeof date === "string" && date.length >= 10 ? { date: date.slice(0, 10) } : {}),
    ...(typeof a.name === "string" ? { name: a.name } : {}),
    ...(typeof a.type === "string" ? { type: a.type } : {}),
    ...(num(a[INTERVAL_SEARCH.ftp]) !== undefined ? { ftp: a[INTERVAL_SEARCH.ftp] } : {}),
    ...(intervals && intervals.length ? { intervals } : {}),
  };
}

// Never throws for upstream trouble: a failed request gives { interval_search_unavailable: true } (and is not cached).
export async function findSimilarEfforts(
  env: IntervalsEnv,
  args: SimilarEffortsArgs = {},
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<SimilarEffortsResult> {
  const q = cleanArgs(args);
  const minSecs = Math.round(q.min_minutes * 60);
  const maxSecs = Math.round(q.max_minutes * 60);
  const minPct = Math.round(q.min_pct_ftp);
  const maxPct = Math.round(q.max_pct_ftp);
  const query = `minSecs=${minSecs}&maxSecs=${maxSecs}&minIntensity=${minPct}&maxIntensity=${maxPct}` +
    `${q.type ? `&type=${q.type}` : ""}${q.min_reps !== undefined ? `&minReps=${q.min_reps}` : ""}${q.max_reps !== undefined ? `&maxReps=${q.max_reps}` : ""}&limit=${q.limit}`;

  const key = new Request(`https://intervalsearch.cache.invalid/?${query}`);
  try {
    const hit = await cache?.match(key);
    if (hit) return await hit.json();
  } catch { /* cache trouble: carry on without it */ }

  let data: any;
  try {
    data = await intervalsGet(env, `${INTERVAL_SEARCH.path}?${query}`, fetchFn);
  } catch (err) {
    const status = typeof (err as any)?.status === "number" ? (err as any).status : "network error";
    return { query: q, attempts: [{ query, status }], interval_search_unavailable: true };
  }
  if (!Array.isArray(data)) return { query: q, attempts: [{ query, status: 200 }], interval_search_unavailable: true };

  // Newest first is what intervals.icu promises; sorting again is cheap and keeps the promise even if it slips.
  const activities = data.filter((a) => a && typeof a === "object")
    .sort((x, y) => String(y[INTERVAL_SEARCH.date] ?? "").localeCompare(String(x[INTERVAL_SEARCH.date] ?? "")));
  const efforts = activities.map((a) => rowFromActivity(a, minSecs, maxSecs, minPct, maxPct)).filter((r): r is EffortRow => !!r).slice(0, q.limit);
  // Probable duplicates (no extra request): only among these rows, using the fields they already carry.
  try {
    const dups = new Map(findDuplicates(activities).map((d) => [String(d.id), d]));
    for (const e of efforts) {
      const d = dups.get(e.id);
      if (d) { e.probable_duplicate_of = String(d.duplicate_of); e.duplicate_reason = d.reason; }
    }
  } catch { /* leave them unmarked */ }

  const result: SimilarEffortsResult = {
    query: q, efforts,
    ...(efforts.length > 0 && efforts.every((e) => !e.intervals) ? { intervals_not_returned: true as const } : {}),
  };
  try {
    await cache?.put(key, new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }));
  } catch { /* not cached this time: fine */ }
  return result;
}
