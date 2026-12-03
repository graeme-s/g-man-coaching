// find_similar_efforts (issue #59, wish list item 11): list every activity that contains an interval of about a given length
// and intensity, newest first, so like-for-like efforts (e.g. every ~20-minute effort at threshold: FTP tests, The Grade,
// Spiral Summit) can be compared over time. Pairs with get_activity (best_efforts, include_intervals) for detail on one result.
//
// Read-only. ONE search request to intervals.icu:
//   GET /athlete/{id}/activities/interval-search?minSecs=&maxSecs=&minIntensity=&maxIntensity=&type=&limit=[&minReps=&maxReps=]
// The search answer carries NO interval detail (CONFIRMED live), so for the first `detail_limit` matches (default 10, max 15)
// we also read that activity's intervals (one batch call, GET athlete/{id}/activities/{ids}?intervals=true, mapped by mapIntervals from activity.ts),
// and report each match's best matching interval (source "detected_interval"). Total requests: 2, plus (only for rows with no detected interval of the searched length) up to 2 fallback requests each.
// FALLBACK (3 Dec): Intervals sometimes splits a ride into short pieces (a team time trial), so NO detected WORK interval is as long
// as the searched minutes. Then that row gets its best effort of a TARGET length from the power data instead (source "best_effort"):
//   GET /activity/{id}/best-efforts?stream=watts&duration=<secs>&count=1 (src/besteffort.ts), then GET /activity/{id}/interval-stats
//   for the heart rate (src/intervalstats.ts). Target = 20 min if 20 is inside the searched minutes, else the midpoint (whole minute).
// REQUEST BUDGET (free plan: 50): 1 search + 1 intervals read per detailed row + at most 2 per fallback row (best-efforts, interval-stats)
//   = 1 + 15 + 30 = 46 at the maximum detail_limit of 15. The fallbacks run inside each row's own parallel task.
// No KV. The tool never
// errors on an upstream problem: it answers { interval_search_unavailable: true }). Bad inputs ARE an error.
import { type FetchFn, type IntervalsEnv, intervalsGet, intervalsGetRoot } from "./intervals";
import { BEST_EFFORTS_PATH, pickBestEffort } from "./besteffort";
import { getIntervalDetail } from "./intervalstats";
import { findDuplicates } from "./duplicates";
import { mapIntervals } from "./activity";
import { finiteOrUndefined } from "./util";

export const DEFAULT_MIN_MINUTES = 15;
export const DEFAULT_MAX_MINUTES = 30;
export const DEFAULT_MIN_PCT_FTP = 90;
export const DEFAULT_MAX_PCT_FTP = 110;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;
export const DEFAULT_TYPE = "POWER"; // the interval type sent when the caller gives none (Intervals would otherwise use AUTO)
export const DEFAULT_DETAIL_LIMIT = 10;
export const MAX_DETAIL_LIMIT = 15;
export const MIN_MINUTES = 1;
export const MAX_MINUTES = 240;
export const MIN_PCT_FTP = 40;
export const MAX_PCT_FTP = 200;
export const SEARCH_TYPES = ["AUTO", "POWER", "HR", "PACE"] as const;

// ---------------------------------------------------------------------------------------------
// ENDPOINT AND FIELDS USED.
// CONFIRMED from docs/intervals-openapi.json (searchForIntervals): path `activities/interval-search`; query minSecs, maxSecs,
//   minIntensity, maxIntensity (all required, integers; "Min intensity percentage"), type (AUTO|POWER|HR|PACE), minReps,
//   maxReps, limit (default 30); "Activities returned most recent first"; the answer is an ARRAY of Activity.
// CONFIRMED Activity fields (names in the spec): id, start_date_local, name, type, icu_ftp, moving_time, average_heartrate.
// CONFIRMED LIVE (2 Dec 2026): the search answer carries NO intervals (intervals_not_returned came back), so each row was only an
//   activity name. Detail now comes from the batch call above (see getIntervalsBatch): per WORK interval we use `label`,
//   `start_time` (seconds from the start), `moving_time`, `average_watts`, `weighted_average_watts` (-> np), `intensity`,
//   `average_heartrate` (names confirmed in the spec's Interval schema). Assumed: Interval.intensity is % of FTP (same unit as the search).
// KEPT UNCONFIRMED (the spec does not say; needs a live look at a search plus its intervals):
//   1. "Intensity percentage" is taken to be % of FTP (the wish list says threshold). Hence the friendly input min_pct_ftp.
//   2. (Settled, see CONFIRMED LIVE above.) If a search row ever DID carry `icu_intervals`, they are still shown as `intervals`
//      after a local re-check; if no row has any detail at all, `intervals_not_returned: true` is set.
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
export const SOURCE_DETECTED = "detected_interval";  // Intervals' own detected WORK interval
export const SOURCE_BEST_EFFORT = "best_effort";      // best stretch of the searched length from the power data (fallback)
export const FALLBACK_PREFERRED_MINUTES = 20;
export interface BestInterval { source?: typeof SOURCE_DETECTED | typeof SOURCE_BEST_EFFORT; outside_intensity_range?: true; label?: string; start_secs?: number; duration_secs: number; avg_watts?: number; intensity_pct?: number; avg_hr?: number; np?: number }
export interface EffortRow {
  id: string; date?: string; name?: string; type?: string; ftp?: number;
  intervals?: EffortInterval[];
  best_interval?: BestInterval;
  best_interval_unavailable?: true;
  probable_duplicate_of?: string; duplicate_reason?: string;
}
export interface SimilarEffortsResult {
  query: { min_minutes: number; max_minutes: number; min_pct_ftp: number; max_pct_ftp: number; type?: string; min_reps?: number; max_reps?: number; limit: number; detail_limit: number };
  efforts?: EffortRow[];
  note?: string;
  suggestion?: string;
  detail_omitted?: number;
  intervals_not_returned?: true;
  attempts?: { query: string; status: number | string }[];
  interval_search_unavailable?: true;
}
export interface SimilarEffortsArgs {
  min_minutes?: number; max_minutes?: number; min_pct_ftp?: number; max_pct_ftp?: number;
  type?: string; min_reps?: number; max_reps?: number; limit?: number; detail_limit?: number;
}



// Checks the inputs and fills in the defaults. Throws a plain Error (shown to Claude) when something is off.
export function cleanArgs(a: SimilarEffortsArgs) {
  const minM = a.min_minutes ?? DEFAULT_MIN_MINUTES;
  const maxM = a.max_minutes ?? DEFAULT_MAX_MINUTES;
  const minP = a.min_pct_ftp ?? DEFAULT_MIN_PCT_FTP;
  const maxP = a.max_pct_ftp ?? DEFAULT_MAX_PCT_FTP;
  const limit = a.limit ?? DEFAULT_LIMIT;
  const detail = a.detail_limit ?? DEFAULT_DETAIL_LIMIT;
  for (const m of [minM, maxM]) if (!(m >= MIN_MINUTES && m <= MAX_MINUTES)) throw new Error(`minutes must be between ${MIN_MINUTES} and ${MAX_MINUTES}`);
  for (const p of [minP, maxP]) if (!(p >= MIN_PCT_FTP && p <= MAX_PCT_FTP)) throw new Error(`% of FTP must be between ${MIN_PCT_FTP} and ${MAX_PCT_FTP}`);
  if (minM > maxM) throw new Error("min_minutes must not be above max_minutes");
  if (minP > maxP) throw new Error("min_pct_ftp must not be above max_pct_ftp");
  if (a.type !== undefined && !(SEARCH_TYPES as readonly string[]).includes(a.type)) throw new Error(`type must be one of ${SEARCH_TYPES.join(", ")}`);
  if (a.min_reps !== undefined && a.max_reps !== undefined && a.min_reps > a.max_reps) throw new Error("min_reps must not be above max_reps");
  if (!(limit >= 1)) throw new Error("limit must be at least 1");
  if (!(detail >= 0)) throw new Error("detail_limit must not be negative");
  return {
    min_minutes: minM, max_minutes: maxM, min_pct_ftp: minP, max_pct_ftp: maxP,
    type: a.type ?? DEFAULT_TYPE,
    ...(a.min_reps !== undefined ? { min_reps: a.min_reps } : {}),
    ...(a.max_reps !== undefined ? { max_reps: a.max_reps } : {}),
    limit: Math.min(Math.floor(limit), MAX_LIMIT),
    detail_limit: Math.min(Math.floor(detail), MAX_DETAIL_LIMIT),
  };
}

// Pure: from the WORK intervals of one activity, pick the best one for the asked search.
// 1) Fits = duration inside the asked minutes AND intensity inside the asked % of FTP (a missing intensity is kept: cannot disprove).
//    The highest average watts wins.
// 2) If none fits, the longest one whose duration is inside the asked minutes. 3) If none even by length: nothing (undefined).
export function pickBestInterval(intervals: any[], minSecs: number, maxSecs: number, minPct: number, maxPct: number): BestInterval | undefined {
  const work = (Array.isArray(intervals) ? intervals : []).filter((i) => i && typeof i === "object" && String(i.type ?? "WORK").toUpperCase() !== "RECOVERY");
  const inLength = work.filter((i) => { const s = finiteOrUndefined(i[INTERVAL_SEARCH.secs]); return s !== undefined && s >= minSecs && s <= maxSecs; });
  const fits = inLength.filter((i) => { const p = finiteOrUndefined(i[INTERVAL_SEARCH.intensity]); return p === undefined || (p >= minPct && p <= maxPct); });
  const best = fits.length
    ? fits.reduce((a, b) => ((finiteOrUndefined(b[INTERVAL_SEARCH.watts]) ?? -1) > (finiteOrUndefined(a[INTERVAL_SEARCH.watts]) ?? -1) ? b : a))
    : inLength.length ? inLength.reduce((a, b) => (b[INTERVAL_SEARCH.secs] > a[INTERVAL_SEARCH.secs] ? b : a)) : undefined;
  if (!best) return undefined;
  const at = (k: string) => finiteOrUndefined(best[k]);
  return {
    source: SOURCE_DETECTED,
    ...(typeof best.label === "string" && best.label ? { label: best.label } : {}),
    ...(at("start_time") !== undefined ? { start_secs: at("start_time") } : {}),
    duration_secs: best[INTERVAL_SEARCH.secs],
    ...(at(INTERVAL_SEARCH.watts) !== undefined ? { avg_watts: at(INTERVAL_SEARCH.watts) } : {}),
    ...(at(INTERVAL_SEARCH.intensity) !== undefined ? { intensity_pct: at(INTERVAL_SEARCH.intensity) } : {}),
    ...(at(INTERVAL_SEARCH.hr) !== undefined ? { avg_hr: at(INTERVAL_SEARCH.hr) } : {}),
    ...(at("weighted_average_watts") !== undefined ? { np: at("weighted_average_watts") } : {}),
  };
}

// Pure: the length (secs) of the fallback best effort: 20 minutes if that is inside the searched minutes, else the midpoint, whole minutes.
export function fallbackTargetSecs(minMinutes: number, maxMinutes: number): number {
  if (FALLBACK_PREFERRED_MINUTES >= minMinutes && FALLBACK_PREFERRED_MINUTES <= maxMinutes) return FALLBACK_PREFERRED_MINUTES * 60;
  return Math.max(1, Math.round((minMinutes + maxMinutes) / 2)) * 60;
}

// The fallback for one row: best effort of targetSecs from the power data. Returns undefined when the ride is too short or has no
// power; THROWS when the best-efforts search itself fails (the caller then sets best_interval_unavailable). The second request
// (interval-stats over the effort) gives avg_hr AND np (normalised power, from weighted_average_watts): NP matters more than
// average power for TTTs and races, where soft-pedalling between pulls drags the average down (#82). If it fails, only avg_hr
// and np are left out. At most 2 requests.
export async function bestEffortFallback(
  env: IntervalsEnv, id: string, targetSecs: number, ftp: number | undefined, movingTime: number | undefined,
  minPct: number, maxPct: number, fetchFn?: FetchFn,
): Promise<BestInterval | undefined> {
  if (movingTime !== undefined && movingTime < targetSecs) return undefined;            // ride shorter than the target: no request
  const effort = pickBestEffort(await intervalsGetRoot(env, BEST_EFFORTS_PATH(id, targetSecs), fetchFn)); // empty = no power
  if (!effort) return undefined;
  let hr: number | undefined;
  let np: number | undefined;
  try {
    const d = await getIntervalDetail(env, id, effort.start_index, effort.end_index, fetchFn);
    hr = d.avg_hr;
    np = d.normalised_power_w !== undefined ? Math.round(d.normalised_power_w) : undefined;
  } catch { /* watts without HR or NP */ }
  const watts = Math.round(effort.average * 10) / 10;
  const pct = ftp ? Math.round((watts / ftp) * 100) : undefined;
  return {
    source: SOURCE_BEST_EFFORT, duration_secs: targetSecs, start_secs: effort.start_index, avg_watts: watts,
    ...(hr !== undefined ? { avg_hr: hr } : {}),
    ...(np !== undefined ? { np } : {}),
    ...(pct !== undefined ? { intensity_pct: pct } : {}),
    ...(pct !== undefined && (pct < minPct || pct > maxPct) ? { outside_intensity_range: true as const } : {}),
  };
}

// A concrete wider search for the "nothing matched" answer.
export function widerSuggestion(q: { min_minutes: number; max_minutes: number; min_pct_ftp: number; max_pct_ftp: number; type?: string }): string {
  const lo = Math.max(MIN_MINUTES, Math.round(q.min_minutes * 0.8));
  const hi = Math.min(MAX_MINUTES, Math.round(q.max_minutes * 1.17));
  const pLo = Math.max(MIN_PCT_FTP, q.min_pct_ftp - 5);
  const pHi = Math.min(MAX_PCT_FTP, q.max_pct_ftp + 5);
  return `Try ${lo}-${hi} min at ${pLo}-${pHi}% of FTP${q.type !== "AUTO" ? ", or type AUTO" : ""}.`;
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
        const s = finiteOrUndefined(iv?.[INTERVAL_SEARCH.secs]);
        const p = finiteOrUndefined(iv?.[INTERVAL_SEARCH.intensity]);
        return (s === undefined || (s >= minSecs && s <= maxSecs)) && (p === undefined || (p >= minPct && p <= maxPct));
      }).map((iv) => ({
        ...(finiteOrUndefined(iv[INTERVAL_SEARCH.secs]) !== undefined ? { duration_secs: iv[INTERVAL_SEARCH.secs] } : {}),
        ...(finiteOrUndefined(iv[INTERVAL_SEARCH.watts]) !== undefined ? { avg_watts: iv[INTERVAL_SEARCH.watts] } : {}),
        ...(finiteOrUndefined(iv[INTERVAL_SEARCH.intensity]) !== undefined ? { intensity_pct: iv[INTERVAL_SEARCH.intensity] } : {}),
        ...(finiteOrUndefined(iv[INTERVAL_SEARCH.hr]) !== undefined ? { avg_hr: iv[INTERVAL_SEARCH.hr] } : {}),
      }))
    : undefined;
  return {
    id: String(id),
    ...(typeof date === "string" && date.length >= 10 ? { date: date.slice(0, 10) } : {}),
    ...(typeof a.name === "string" ? { name: a.name } : {}),
    ...(typeof a.type === "string" ? { type: a.type } : {}),
    ...(finiteOrUndefined(a[INTERVAL_SEARCH.ftp]) !== undefined ? { ftp: a[INTERVAL_SEARCH.ftp] } : {}),
    ...(intervals && intervals.length ? { intervals } : {}),
  };
}

// Intervals for several activities in ONE request: GET athlete/{id}/activities/{id1,id2,...}?intervals=true
// (answer = an array of activities, each with icu_intervals and icu_groups; ids that do not exist are left out).
// Returns id -> { icu_intervals, icu_groups }. Never throws: a failed request gives an empty map.
export async function getIntervalsBatch(env: IntervalsEnv, ids: string[], fetchFn?: FetchFn): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  try {
    const data = await intervalsGet(env, `activities/${ids.map(encodeURIComponent).join(",")}?intervals=true`, fetchFn);
    if (Array.isArray(data)) for (const a of data) if (a && a.id !== undefined && a.id !== null) out.set(String(a.id), { icu_intervals: a.icu_intervals, icu_groups: a.icu_groups });
  } catch { /* every row is then marked unavailable */ }
  return out;
}

// Never throws for upstream trouble: a failed request gives { interval_search_unavailable: true }.
export async function findSimilarEfforts(
  env: IntervalsEnv,
  args: SimilarEffortsArgs = {},
  fetchFn?: FetchFn,
): Promise<SimilarEffortsResult> {
  const q = cleanArgs(args);
  const minSecs = Math.round(q.min_minutes * 60);
  const maxSecs = Math.round(q.max_minutes * 60);
  const minPct = Math.round(q.min_pct_ftp);
  const maxPct = Math.round(q.max_pct_ftp);
  const query = `minSecs=${minSecs}&maxSecs=${maxSecs}&minIntensity=${minPct}&maxIntensity=${maxPct}` +
    `&type=${q.type}${q.min_reps !== undefined ? `&minReps=${q.min_reps}` : ""}${q.max_reps !== undefined ? `&maxReps=${q.max_reps}` : ""}&limit=${q.limit}`;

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

  // Best interval for the first detail_limit matches, in parallel (getIntervalsBatch never throws).
  const detailed = efforts.slice(0, q.detail_limit);
  const movingTime = new Map(activities.map((a) => [String(a[INTERVAL_SEARCH.id]), finiteOrUndefined(a[INTERVAL_SEARCH.secs])]));
  const target = fallbackTargetSecs(q.min_minutes, q.max_minutes);
  // ONE request for all the detail rows' intervals (instead of one per row). If it fails, every detailed row is marked unavailable.
  const batch = detailed.length ? await getIntervalsBatch(env, detailed.map((e) => e.id), fetchFn) : new Map<string, any>();
  await Promise.all(detailed.map(async (e) => {
    try {
      const d: any = batch.has(e.id) ? mapIntervals(batch.get(e.id)) : { intervals_unavailable: true };
      if (d?.intervals_unavailable || !Array.isArray(d?.intervals)) { e.best_interval_unavailable = true; return; }
      const best = pickBestInterval(d.intervals, minSecs, maxSecs, minPct, maxPct);
      if (best) { e.best_interval = best; return; }
      // No detected WORK interval of the searched length (e.g. a TTT split into short pulls): use the power data instead.
      try {
        const fb = await bestEffortFallback(env, e.id, target, e.ftp, movingTime.get(e.id), minPct, maxPct, fetchFn);
        if (fb) e.best_interval = fb;
      } catch { e.best_interval_unavailable = true; }
    } catch { e.best_interval_unavailable = true; }
  }));
  const omitted = efforts.length - detailed.length;
  const noDetail = efforts.length > 0 && efforts.every((e) => !e.intervals && !e.best_interval);

  return {
    query: q, efforts,
    ...(efforts.length === 0 ? { note: "No efforts matched this search.", suggestion: widerSuggestion(q) } : {}),
    ...(omitted > 0 ? { detail_omitted: omitted } : {}),
    ...(noDetail ? { intervals_not_returned: true as const } : {}),
  };
}
