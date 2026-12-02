// get_run_pace (issue #60, wish list item 12): RUNNING numbers, read-only.
//   1. Best pace curve: best time and pace (min/km) for 1 km, 5 km and 10 km in each window (default last 42 and 365 days),
//      with the date and activity id of each best. A distance with no data is left out.
//   2. Best 5 km efforts: the best 5 km time inside each run, newest first, up to 10 (for parkrun progress).
//   3. Threshold pace from the Run sport settings (the same cached read get_snapshot uses), shown as min/km.
// The athlete runs only occasionally, so EMPTY answers are normal and are written out in plain words
// ("no runs in this window"), never left as a silent blank.
//
// Read-only. Each half is its own request and its own 1 hour cache entry (caches.default, never KV), and each can fail
// on its own: pace_curve_unavailable / efforts_5k_unavailable / threshold_pace_unavailable. The tool never errors.
//
// f1/f2/f3: the spec marks these query parameters "required", but power-curves (which works live) is called without them,
// so we do the same (as hrcurve.ts does). A 4xx shows up as pace_curve_unavailable and `attempts` says the status.
import { type FetchFn, type IntervalsEnv, intervalsGet, shiftDate, todayFor } from "./intervals";
import { cleanList } from "./powercurve";
import { SPORT_SETTINGS_FIELDS, getSportSettings } from "./settings";

export const DEFAULT_WINDOWS = [42, 365];
export const MAX_WINDOW_DAYS = 730;
export const MAX_WINDOWS = 5;
export const DEFAULT_DAYS_FOR_5K = 365;
export const MAX_DAYS_FOR_5K = 730;
export const MAX_EFFORTS = 10;
export const DISTANCES: { metres: number; label: string }[] = [
  { metres: 1000, label: "1 km" },
  { metres: 5000, label: "5 km" },
  { metres: 10000, label: "10 km" },
];
const CACHE_SECONDS = 60 * 60;
// A running pace outside 1:40 to 20:00 per km is not a real run: it means we misread the unit, so we leave it out.
const MIN_SECS_PER_KM = 100;
const MAX_SECS_PER_KM = 1200;

// ---------------------------------------------------------------------------------------------
// ENDPOINTS AND FIELDS USED. From docs/intervals-openapi.json; none seen in a real response yet.
//
// A) listAthletePaceCurves  GET pace-curves  (ext empty = JSON), query `type=Run`, `curves` ("42d,365d"; "42d" = past 42
//    days is CONFIRMED in the spec text for power-curves, "ending today" is an ASSUMPTION; if it gets a 4xx the date-range
//    form "r.<from>.<to>" is tried).
//    Answer DataCurveSetPaceCurve { list: [DataCurve], activities: { <id>: Activity } }, one list entry per curve in request
//    order (ASSUMPTION, same as power-curves). Each curve has distance[] (metres, CONFIRMED name, float), values[]
//    (CONFIRMED name, int32) and activity_id[] (CONFIRMED name), lined up by index.
//    UNCONFIRMED: the spec does not say what `values` MEANS for a pace curve. We ASSUME it is the best TIME in SECONDS for
//    distance[i] (pace = time / distance). Guard: if that gives a pace outside 1:40 to 20:00 per km the point is dropped,
//    so a wrong guess (e.g. values really being speed) shows as "no data" and not as a wrong time.
//    Date of a best: activities[<id>].start_date_local, first 10 characters (ASSUMPTION that `activities` is filled in).
//
// B) activity-pace-curves  GET activity-pace-curves  query oldest, newest (both REQUIRED in the spec), type=Run, distances=5000.
//    The spec gives NO response schema ("OK" only). ASSUMPTION, by analogy with ActivityPowerCurvePayload:
//    { distances: [5000], curves: [ { id, start_date_local, secs: [<best time in seconds per distance>] } ] }.
//    To be forgiving we accept the distance list under `distances` or `distance` and the times under `secs`, `values` or `times`;
//    with no distance list at all and one distance requested, index 0 is used. Time in seconds, same unit ASSUMPTION and guard as A.
//
// C) Run sport settings, via getSportSettings (settings.ts, cached 1 hour, shared with get_snapshot): `threshold_pace` (number,
//    SCHEMA says only "float") and `pace_units` (SCHEMA enum: SECS_100M, SECS_100Y, MINS_KM, MINS_MILE, SECS_500M, SECS_400M,
//    SECS_250M, NONE). ASSUMPTION (the same as get_snapshot): threshold_pace is METRES PER SECOND whatever pace_units says;
//    pace_units is only the unit intervals.icu DISPLAYS. We convert m/s to min/km (1000 / v seconds per km). If the number is
//    not a plausible running speed (0.5 to 12 m/s) we do not guess: we return it raw, unformatted.
// ---------------------------------------------------------------------------------------------
export const PACE_CURVE = {
  path: "pace-curves",
  relativeCurve: (days: number) => `${days}d`,
  rangeCurve: (oldest: string, newest: string) => `r.${oldest}.${newest}`,
  list: "list",
  distance: "distance",
  values: "values",
  activityId: "activity_id",
  activities: "activities",
  activityDate: "start_date_local",
} as const;
export const ACTIVITY_PACE = {
  path: "activity-pace-curves",
  curves: "curves",
  distanceLists: ["distances", "distance"],
  timeLists: ["secs", "values", "times"],
  id: "id",
  date: "start_date_local",
} as const;

export interface PaceBest {
  distance_m: number; label: string; time_secs: number; time: string; pace: string; pace_secs_per_km: number;
  date?: string; activity_id?: string;
}
export interface PaceWindow { days: number; from: string; to: string; bests: PaceBest[]; note?: string }
export interface Effort5k { date?: string; activity_id?: string; time_secs: number; time: string; pace: string; pace_secs_per_km: number }
export interface ThresholdPace { raw: number; pace_units?: string; pace?: string; pace_secs_per_km?: number; note: string }
export interface Attempt { query: string; status: number | string }
export interface RunPaceResult {
  type: "Run";
  windows?: PaceWindow[];
  efforts_5k?: Effort5k[];
  efforts_5k_note?: string;
  threshold_pace?: ThresholdPace;
  attempts?: Attempt[];
  pace_curve_unavailable?: true;
  efforts_5k_unavailable?: true;
  threshold_pace_unavailable?: true;
}

type CacheLike = Pick<Cache, "match" | "put"> | null;

// ---- formatting (pure) ----
const pad = (n: number) => String(n).padStart(2, "0");
// 1234 secs -> "20:34"; 3725 -> "1:02:05".
export function formatTime(secs: number): string {
  const s = Math.round(secs);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
// 300 secs per km -> "5:00" (min/km).
export const formatPace = (secsPerKm: number) => formatTime(secsPerKm);
// Time for a distance -> seconds per km, or undefined when it is not a believable running pace (see the guard above).
function paceOf(timeSecs: unknown, metres: number): number | undefined {
  if (typeof timeSecs !== "number" || !(timeSecs > 0) || !(metres > 0)) return undefined;
  const p = (timeSecs / metres) * 1000;
  return p >= MIN_SECS_PER_KM && p <= MAX_SECS_PER_KM ? p : undefined;
}
const timeFields = (timeSecs: number, metres: number) => {
  const p = paceOf(timeSecs, metres)!;
  return { time_secs: Math.round(timeSecs), time: formatTime(timeSecs), pace: formatPace(p), pace_secs_per_km: Math.round(p) };
};
const dateOf = (v: unknown) => (typeof v === "string" && v.length >= 10 ? v.slice(0, 10) : undefined);

// Pure: one curve in, the bests at 1, 5 and 10 km out. A distance with no usable value is left out.
export function bestsFromCurve(curve: any, activities: any): PaceBest[] {
  const dist = curve?.[PACE_CURVE.distance];
  const values = curve?.[PACE_CURVE.values];
  if (!Array.isArray(dist) || !Array.isArray(values)) return [];
  const ids = curve?.[PACE_CURVE.activityId];
  const out: PaceBest[] = [];
  for (const d of DISTANCES) {
    const i = dist.findIndex((x: unknown) => typeof x === "number" && Math.abs(x - d.metres) < 0.5);
    if (i < 0 || paceOf(values[i], d.metres) === undefined) continue;
    const raw = Array.isArray(ids) ? ids[i] : undefined;
    const id = raw === undefined || raw === null || raw === "" ? undefined : String(raw);
    const date = id !== undefined ? dateOf(activities?.[id]?.[PACE_CURVE.activityDate]) : undefined;
    out.push({
      distance_m: d.metres, label: d.label, ...timeFields(values[i], d.metres),
      ...(date ? { date } : {}), ...(id !== undefined ? { activity_id: id } : {}),
    });
  }
  return out;
}

// Pure: the activity-pace-curves answer in, the best 5 km per activity out, newest first, at most MAX_EFFORTS.
export function efforts5kFrom(data: any): Effort5k[] {
  const curves = Array.isArray(data?.[ACTIVITY_PACE.curves]) ? data[ACTIVITY_PACE.curves] : Array.isArray(data) ? data : [];
  let distances: unknown;
  for (const k of ACTIVITY_PACE.distanceLists) if (Array.isArray(data?.[k])) { distances = data[k]; break; }
  const idx = Array.isArray(distances) ? distances.findIndex((x) => typeof x === "number" && Math.abs(x - 5000) < 0.5) : 0;
  if (idx < 0) return [];
  const out: Effort5k[] = [];
  for (const c of curves) {
    let times: unknown;
    for (const k of ACTIVITY_PACE.timeLists) if (Array.isArray(c?.[k])) { times = c[k]; break; }
    const t = Array.isArray(times) ? times[idx] : undefined;
    if (paceOf(t, 5000) === undefined) continue;
    const date = dateOf(c?.[ACTIVITY_PACE.date]);
    const id = c?.[ACTIVITY_PACE.id];
    out.push({
      ...(date ? { date } : {}), ...(id !== undefined && id !== null && id !== "" ? { activity_id: String(id) } : {}),
      ...timeFields(t as number, 5000),
    });
  }
  // Newest first; an effort without a date goes last. The sort is stable, so equal dates keep their order.
  out.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return out.slice(0, MAX_EFFORTS);
}

// Pure: the Run entry of sport-settings in, threshold pace out (undefined when the entry has no threshold pace).
export function thresholdPaceFrom(entry: any): ThresholdPace | undefined {
  const raw = entry?.[SPORT_SETTINGS_FIELDS.thresholdPace];
  if (typeof raw !== "number" || !(raw > 0)) return undefined;
  const units = typeof entry?.[SPORT_SETTINGS_FIELDS.paceUnits] === "string" ? entry[SPORT_SETTINGS_FIELDS.paceUnits] : undefined;
  const base = { raw, ...(units ? { pace_units: units } : {}) };
  if (raw >= 0.5 && raw <= 12) {
    const secs = 1000 / raw;
    return { ...base, pace: formatPace(secs), pace_secs_per_km: Math.round(secs), note: "threshold_pace is stored as metres per second; shown here as min/km" };
  }
  return { ...base, note: "threshold_pace is not a plausible speed in m/s, so it is NOT converted; read it with pace_units and say the unit is unclear" };
}

// ---- cached request helpers ----
async function cached<T>(cache: CacheLike, keyUrl: string, make: () => Promise<T | undefined>): Promise<T | undefined> {
  const key = new Request(keyUrl);
  try {
    const hit = await cache?.match(key);
    if (hit) return await hit.json();
  } catch { /* cache trouble: carry on without it */ }
  const value = await make();
  if (value === undefined) return undefined; // failures are never cached
  try {
    await cache?.put(key, new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }));
  } catch { /* not cached this time: fine */ }
  return value;
}
const statusOf = (err: unknown) => (typeof (err as any)?.status === "number" ? (err as any).status : "network error");

async function paceCurveHalf(env: IntervalsEnv, ranges: { days: number; from: string; to: string }[], fetchFn: FetchFn | undefined, attempts: Attempt[]) {
  // The "42d" form first; only a 4xx (wrong way of asking) retries with date ranges.
  const forms = [ranges.map((r) => PACE_CURVE.relativeCurve(r.days)), ranges.map((r) => PACE_CURVE.rangeCurve(r.from, r.to))];
  let data: any;
  for (const curves of forms) {
    const query = `type=Run&curves=${curves.join(",")}`;
    try {
      data = await intervalsGet(env, `${PACE_CURVE.path}?${query}`, fetchFn);
      attempts.push({ query, status: 200 });
      break;
    } catch (err) {
      const status = statusOf(err);
      attempts.push({ query, status });
      if (typeof status !== "number" || status < 400 || status >= 500) break;
    }
  }
  const list = Array.isArray(data?.[PACE_CURVE.list]) ? data[PACE_CURVE.list] : Array.isArray(data) ? data : undefined;
  if (!list) return undefined;
  return ranges.map((r, i): PaceWindow => {
    const bests = bestsFromCurve(list[i], data?.[PACE_CURVE.activities]);
    return { ...r, bests, ...(bests.length === 0 ? { note: "no runs in this window" } : {}) };
  });
}

// Never throws: each half that fails is left out and flagged (and is not cached).
export async function getRunPace(
  env: IntervalsEnv,
  args: { windows?: number[]; days_for_5k?: number } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<RunPaceResult> {
  const windows = cleanList(args.windows, DEFAULT_WINDOWS, 1, MAX_WINDOW_DAYS, MAX_WINDOWS);
  const days5k = Number.isFinite(args.days_for_5k) ? Math.min(MAX_DAYS_FOR_5K, Math.max(1, Math.floor(args.days_for_5k!))) : DEFAULT_DAYS_FOR_5K;
  const today = todayFor(env, now);
  const ranges = windows.map((days) => ({ days, from: shiftDate(today, -(days - 1)), to: today }));
  const oldest = shiftDate(today, -(days5k - 1));
  const curveAttempts: Attempt[] = [];
  const effortAttempts: Attempt[] = [];
  const result: RunPaceResult = { type: "Run" };

  const [curveWindows, efforts, settings] = await Promise.all([
    cached<PaceWindow[]>(cache, `https://runpace.cache.invalid/curve?today=${today}&windows=${windows.join(",")}`,
      () => paceCurveHalf(env, ranges, fetchFn, curveAttempts).catch(() => undefined)),
    cached<Effort5k[]>(cache, `https://runpace.cache.invalid/5k?today=${today}&days=${days5k}`, async () => {
      const query = `oldest=${oldest}&newest=${today}&type=Run&distances=5000`;
      try {
        const data = await intervalsGet(env, `${ACTIVITY_PACE.path}?${query}`, fetchFn);
        effortAttempts.push({ query, status: 200 });
        // An answer we cannot read as a list at all is a failure; a readable but empty list is a real "no runs".
        const readable = Array.isArray(data?.[ACTIVITY_PACE.curves]) || Array.isArray(data);
        return readable ? efforts5kFrom(data) : undefined;
      } catch (err) {
        effortAttempts.push({ query, status: statusOf(err) });
        return undefined;
      }
    }),
    getSportSettings(env, fetchFn, cache).catch(() => undefined),
  ]);

  if (curveWindows) result.windows = curveWindows; else result.pace_curve_unavailable = true;
  if (efforts) {
    result.efforts_5k = efforts;
    if (efforts.length === 0) result.efforts_5k_note = `no 5 km runs in the last ${days5k} days`;
  } else result.efforts_5k_unavailable = true;

  // Threshold pace: no run entry or no threshold_pace set is not an error, it is simply left out.
  const runEntry = settings?.find((e) => Array.isArray(e?.[SPORT_SETTINGS_FIELDS.types]) && e[SPORT_SETTINGS_FIELDS.types].includes("Run"));
  const threshold = thresholdPaceFrom(runEntry);
  if (threshold) result.threshold_pace = threshold;
  else if (!settings) result.threshold_pace_unavailable = true;

  // `attempts` only for the halves that failed, to diagnose.
  const failed = [...(result.pace_curve_unavailable ? curveAttempts : []), ...(result.efforts_5k_unavailable ? effortAttempts : [])];
  if (failed.length) result.attempts = failed;
  return result;
}
