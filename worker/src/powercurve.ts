// get_power_curve (issue #25): best power at 5 s, 1, 5, 20 and 60 min for each window (default last 42 and 90 days),
// with the date and activity each best was set. Read-only GETs, no KV; the answer is cached for 1 hour in caches.default.
//
// DESIGN (why it is cheap): at most TWO intervals.icu requests per call, and no streams are ever read.
//   1. ONE getActivities call over the longest window. Gives the candidate rides: not a duplicate (splitDuplicates)
//      and with real power (hasPower). A ride with power is indoor, because the athlete has no outdoor power meter
//      (Zwift rides also carry a virtual latlng stream, so GPS can't tell). type / trainer are never used.
//   2. Where the numbers come from, first one that works:
//      a) "activities": the activity records already carry a per-activity power curve (ASSUMPTION, see POWER_CURVE).
//         Then no second request is needed and the rule above is applied exactly.
//      b) "athlete power-curves": ONE athlete-level request for all windows (ASSUMPTION about the path and shape).
//         LIMITATION: that endpoint cannot be filtered by our rule. We check every best against the candidate rides
//         from step 1: a best set by an activity that is not a candidate (a duplicate, or a ride without power)
//         is left out and counted in `excluded_efforts`, instead of being shown as if it were fine. A HealthFit copy has
//         no power data, and neither does an outdoor ride, so in practice nothing is excluded.
import { type FetchFn, type IntervalsEnv, getActivities, intervalsGet, shiftDate, todayFor, DEFAULT_TIMEZONE } from "./intervals";
import { hasPower, splitDuplicates } from "./duplicates";
import { activityDate } from "./weekly";

export const DEFAULT_WINDOWS = [42, 90];
export const DEFAULT_DURATIONS = [5, 60, 300, 1200, 3600]; // 5 s, 1, 5, 20 and 60 min
export const MAX_WINDOW_DAYS = 365;
export const MAX_DURATION_SECS = 6 * 3600;
export const MAX_WINDOWS = 5;
export const MAX_DURATIONS = 10;
const CACHE_SECONDS = 60 * 60;

// ---------------------------------------------------------------------------------------------
// FIELDS AND ENDPOINTS USED. Nothing here has been checked against real intervals.icu data (the sandbox can't reach it).
// ---------------------------------------------------------------------------------------------
export const POWER_CURVE = {
  // CONFIRMED: `id`, `start_date_local`, `stream_types`, `device_watts` (via duplicates.ts / weekly.ts).
  // ASSUMPTION (path a): an activity record may carry its own curve under one of these names, shaped
  // { secs: number[], watts: number[] } (or `values` instead of `watts`). If the real activity list has none, path b is used.
  activityFields: ["icu_power_curve", "power_curve"],
  // ASSUMPTION (path b): GET /athlete/{id}/power-curves?curves=<range,range>&type=<type> answers
  // { list: [{ id, secs: number[], watts|values: number[], activity_id: string[] }] }, one entry per requested curve,
  // best first-to-last in request order. `activity_id[i]` is the activity that set `watts[i]`.
  path: "power-curves",
  // ASSUMPTION: a curve can be asked for as a date range, "r.<oldest>.<newest>" (local dates, so the window is exact).
  rangeCurve: (oldest: string, newest: string) => `r.${oldest}.${newest}`,
  // ASSUMPTION: type filter. Rides with power are VirtualRide (Zwift); we ask for both and then check each best
  // against our own rule, so the type is only a way to shrink the answer, never what decides indoor.
  types: "Ride,VirtualRide",
  list: "list",
  secs: "secs",
  values: ["watts", "values"],
  activityId: "activity_id",
} as const;

export interface Best { secs: number; watts: number; date: string; activity_id: string }
export interface WindowResult { days: number; from: string; to: string; bests: Best[] }
export interface PowerCurveResult {
  windows: WindowResult[];
  durations_secs: number[];
  source: string;
  rides_considered: number;
  excluded_efforts: number;
}

type CacheLike = Pick<Cache, "match" | "put"> | null;
type Curve = { secs: unknown; watts: unknown; ids?: unknown };

const numbers = (v: unknown): v is number[] => Array.isArray(v);

// Clean the inputs: whole numbers in range, no repeats, smallest first.
export function cleanList(list: number[] | undefined, fallback: number[], min: number, max: number, count: number): number[] {
  const src = list && list.length ? list : fallback;
  const clean = src.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n >= min && n <= max);
  return [...new Set(clean)].sort((a, b) => a - b).slice(0, count);
}

// The watts of a curve at exactly `secs` seconds, with the activity index it came from. Undefined when not there.
function pointAt(curve: Curve, secs: number): { watts: number; activity?: string } | undefined {
  if (!numbers(curve.secs) || !numbers(curve.watts)) return undefined;
  const i = curve.secs.indexOf(secs);
  const watts = curve.watts[i];
  if (i < 0 || typeof watts !== "number" || !(watts > 0)) return undefined;
  const id = Array.isArray(curve.ids) ? curve.ids[i] : undefined;
  return { watts, activity: id === undefined || id === null ? undefined : String(id) };
}

const curveOf = (o: any, ids?: string): Curve | undefined => {
  const watts = POWER_CURVE.values.map((f) => o?.[f]).find(numbers);
  return numbers(o?.[POWER_CURVE.secs]) && watts ? { secs: o[POWER_CURVE.secs], watts, ids: ids ? o?.[ids] : undefined } : undefined;
};

// Path a: best per duration, straight from the candidate rides' own curves.
function bestsFromActivities(rides: { id: string; date: string; curve: Curve }[], from: string, to: string, durations: number[]): Best[] {
  const out: Best[] = [];
  for (const secs of durations) {
    let best: Best | undefined;
    for (const r of rides) {
      if (r.date < from || r.date > to) continue;
      const p = pointAt(r.curve, secs);
      // Ties go to the more recent ride.
      if (p && (!best || p.watts > best.watts || (p.watts === best.watts && r.date > best.date))) {
        best = { secs, watts: p.watts, date: r.date, activity_id: r.id };
      }
    }
    if (best) out.push(best);
  }
  return out;
}

// Pure part: raw activities in, result out. `fetchCurves` is only called when no activity carries its own curve.
export async function buildPowerCurve(
  activities: any[], windows: number[], durations: number[], today: string, timeZone: string,
  fetchCurves: (ranges: string[]) => Promise<any>,
): Promise<PowerCurveResult> {
  const { kept } = splitDuplicates(activities);
  const candidates = kept.filter(hasPower);
  const dated = candidates.flatMap((a) => {
    const date = activityDate(a, timeZone);
    return date && a.id !== undefined ? [{ a, id: String(a.id), date }] : [];
  });
  const ranges = windows.map((days) => ({ days, from: shiftDate(today, -(days - 1)), to: today }));

  // Path a: the activity records carry a curve.
  const own = dated.flatMap(({ a, id, date }) => {
    const raw = POWER_CURVE.activityFields.map((f) => a[f]).find((c) => c && typeof c === "object");
    const curve = raw && curveOf(raw);
    return curve ? [{ id, date, curve }] : [];
  });
  if (own.length) {
    return {
      windows: ranges.map((r) => ({ ...r, bests: bestsFromActivities(own, r.from, r.to, durations) })),
      durations_secs: durations,
      source: `activities.${POWER_CURVE.activityFields.join("|")} (per-activity curves, non-duplicate rides with power)`,
      rides_considered: own.length,
      excluded_efforts: 0,
    };
  }

  // Path b: one athlete-level request for every window.
  const data = await fetchCurves(ranges.map((r) => POWER_CURVE.rangeCurve(r.from, r.to)));
  const list = Array.isArray(data?.[POWER_CURVE.list]) ? data[POWER_CURVE.list] : Array.isArray(data) ? data : [];
  const byId = new Map(dated.map((d) => [d.id, d.date]));
  let excluded = 0;
  const out = ranges.map((r, i) => {
    const curve = curveOf(list[i], POWER_CURVE.activityId);
    const bests: Best[] = [];
    for (const secs of durations) {
      const p = curve && pointAt(curve, secs);
      if (!p) continue;
      const date = p.activity === undefined ? undefined : byId.get(p.activity);
      // The best must belong to a candidate ride (not a duplicate, has power). Otherwise leave it out and say so.
      if (!date) { excluded++; continue; }
      bests.push({ secs, watts: p.watts, date, activity_id: p.activity! });
    }
    return { ...r, bests };
  });
  return {
    windows: out,
    durations_secs: durations,
    source: `athlete power-curves endpoint (one request for all windows), checked against ${dated.length} non-duplicate rides with power`,
    rides_considered: dated.length,
    excluded_efforts: excluded,
  };
}

export async function getPowerCurve(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[] } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<PowerCurveResult> {
  const windows = cleanList(args.windows, DEFAULT_WINDOWS, 1, MAX_WINDOW_DAYS, MAX_WINDOWS);
  const durations = cleanList(args.durations, DEFAULT_DURATIONS, 1, MAX_DURATION_SECS, MAX_DURATIONS);
  const today = todayFor(env, now);
  const timeZone = env.TIMEZONE || DEFAULT_TIMEZONE;

  // Cache key: the day, the windows and the durations (so a new day or different question never reuses an answer).
  const key = new Request(`https://powercurve.cache.invalid/?today=${today}&windows=${windows.join(",")}&durations=${durations.join(",")}`);
  const hit = await cache?.match(key);
  if (hit) return hit.json();

  // Request 1: all activities of the longest window (one extra day each side, as the weekly summary does).
  const longest = windows[windows.length - 1];
  const data = await getActivities(env, shiftDate(today, -longest), shiftDate(today, 1), fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");

  const result = await buildPowerCurve(data, windows, durations, today, timeZone, (ranges) =>
    // Request 2 (only when the activities carry no curves).
    intervalsGet(env, `${POWER_CURVE.path}?type=${POWER_CURVE.types}&curves=${ranges.join(",")}`, fetchFn));

  await cache?.put(
    key,
    new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }),
  );
  return result;
}
