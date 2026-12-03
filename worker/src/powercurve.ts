// get_power_curve (issue #25): best power at 5 s, 1, 5, 20 and 60 min for each window (default last 42 and 90 days),
// with the date and activity each best was set. Read-only GETs, no KV.
//
// DESIGN (why it is cheap): normally THREE intervals.icu requests per call, and no streams are ever read.
//   1. ONE getActivities call over the longest window. Gives the candidate rides: not a duplicate (splitDuplicates)
//      and with real power (hasPower). A ride with power is indoor, because the athlete has no outdoor power meter
//      (Zwift rides also carry a virtual latlng stream, so GPS can't tell). type / trainer are never used.
//   2. Where the numbers come from, first one that works (NOTE: the real activity record has NO per-activity curve, so in
//      practice path b is the one that runs):
//      a) "activities": the activity records already carry a per-activity power curve (not in the spec, see POWER_CURVE).
//         Then no second request is needed and the rule above is applied exactly.
//      b) "athlete power-curves": ONE request PER SPORT TYPE (VirtualRide, then Ride), each asking for all windows at once.
//         The endpoint answered 422 when given a list of types, so each type is asked on its own. The windows are asked
//         as simple relative curves ("42d,90d"); if that gets a 4xx the date-range form ("r.<from>.<to>") is tried instead.
//         The answers of the two types are merged by taking the best watts per duration. Every request and its HTTP
//         status goes into `attempts`, so a live test shows exactly what worked.
//         LIMITATION: that endpoint cannot be filtered by our rule. We check every best against the candidate rides
//         from step 1: a best set by an activity that is not a candidate (a duplicate, or a ride without power)
//         is left out and counted in `excluded_efforts`, instead of being shown as if it were fine. A HealthFit copy has
//         no power data, and neither does an outdoor ride, so in practice nothing is excluded.
import { type FetchFn, type IntervalsEnv, getActivities, intervalsGet, shiftDate, todayFor, timezoneOf } from "./intervals";
import { DUPLICATE_FIELDS, hasPower, splitDuplicates } from "./duplicates";
import { activityDate } from "./weekly";

export const DEFAULT_WINDOWS = [42, 90];
export const DEFAULT_DURATIONS = [5, 60, 180, 300, 600, 1200, 3600]; // 5 s, 1, 3, 5, 10, 20 and 60 min
export const MAX_WINDOW_DAYS = 365;
export const MAX_DURATION_SECS = 6 * 3600;
export const MAX_WINDOWS = 5;
export const MAX_DURATIONS = 10;

// ---------------------------------------------------------------------------------------------
// FIELDS AND ENDPOINTS USED. Names are from docs/intervals-openapi.json; the power-curves request form was confirmed live on 3 Dec 2026 (see below).
// ---------------------------------------------------------------------------------------------
export const POWER_CURVE = {
  // CONFIRMED: `id`, `start_date_local`, `stream_types`, `device_watts` (via duplicates.ts / weekly.ts).
  // Path a (kept as a harmless fallback): an activity record may carry its own curve under one of these names, shaped
  // { secs: number[], watts: number[] } (or `values` instead of `watts`). NOT in the spec's Activity schema, and real records have none
  // (see the note at the top), so path b is the one that runs.
  activityFields: ["icu_power_curve", "power_curve"],
  // Path b: GET /athlete/{id}/power-curves?type=<ONE type>&curves=<id,id> answers
  // { list: [{ id, secs: number[], values: number[], activity_id: string[] }], activities: {...} }. CONFIRMED by the spec (DataCurveSetPowerCurve,
  // PowerCurve) and CONFIRMED live 3 Dec 2026 that `type=VirtualRide&curves=42d,90d` returns 200.
  // CONFIRMED live 3 Dec 2026 (42d vs 90d give different, consistent bests, longer >= shorter): one entry per requested curve, in request order, and `activities` is filled in. `activity_id[i]` is the activity that set `values[i]`.
  path: "power-curves",
  // CONFIRMED (spec text "42d (past 42 days)"; live 3 Dec 2026, HTTP 200): a curve can be asked for as "<n>d" (the last n days) ...
  relativeCurve: (days: number) => `${days}d`,
  // ... or, as the fallback, as a date range "r.<oldest>.<newest>" (local dates, so the window is exact).
  rangeCurve: (oldest: string, newest: string) => `r.${oldest}.${newest}`,
  // The type filter takes ONE type (a list gave 422). Rides with power are VirtualRide (Zwift) or Ride; we ask for each
  // and then check every best against our own rule, so the type is only a way to shrink the answer, never what decides indoor.
  types: ["VirtualRide", "Ride"],
  list: "list",
  secs: "secs",
  values: ["watts", "values"],
  activityId: ["activity_id", "activity_ids"],
} as const;

// What get_power_curve asks intervals.icu for: what duplicate detection and the indoor rule read, `type` is not needed,
// plus the per-activity curve fields of path a (kept so that path still works if intervals.icu ever sends them).
export const POWER_CURVE_ACTIVITY_FIELDS: readonly string[] = [...new Set([...DUPLICATE_FIELDS, ...POWER_CURVE.activityFields])];

export interface Best { secs: number; watts: number; date: string; activity_id: string }
export interface WindowResult { days: number; from: string; to: string; bests: Best[] }
export interface Attempt { query: string; status: number | string }
export interface PowerCurveResult {
  windows: WindowResult[];
  durations_secs: number[];
  source: string;
  rides_considered: number;
  excluded_efforts: number;
  attempts: Attempt[]; // every power-curves request made: its query and HTTP status (200 = worked)
}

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

const curveOf = (o: any, withIds = false): Curve | undefined => {
  const watts = POWER_CURVE.values.map((f) => o?.[f]).find(numbers);
  const ids = withIds ? POWER_CURVE.activityId.map((f) => o?.[f]).find(Array.isArray) : undefined;
  return numbers(o?.[POWER_CURVE.secs]) && watts ? { secs: o[POWER_CURVE.secs], watts, ids } : undefined;
};

// The list of curves in an answer: either { list: [...] } or a bare array.
const curveList = (data: any): any[] => (Array.isArray(data?.[POWER_CURVE.list]) ? data[POWER_CURVE.list] : Array.isArray(data) ? data : []);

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
  fetchCurves: (query: string) => Promise<any>,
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
      attempts: [],
    };
  }

  // Path b: one request per sport type, each for all windows. A 4xx on the "42d" form retries that type with date ranges.
  const attempts: Attempt[] = [];
  const answers: any[][] = []; // one curve list per type that answered
  for (const type of POWER_CURVE.types) {
    const forms = [
      ranges.map((r) => POWER_CURVE.relativeCurve(r.days)),
      ranges.map((r) => POWER_CURVE.rangeCurve(r.from, r.to)),
    ];
    for (const curves of forms) {
      const query = `type=${type}&curves=${curves.join(",")}`;
      try {
        const data = await fetchCurves(query);
        attempts.push({ query, status: 200 });
        answers.push(curveList(data));
        break;
      } catch (err) {
        const status = typeof (err as any)?.status === "number" ? (err as any).status : "network error";
        attempts.push({ query, status });
        // Only a client error (4xx) means "wrong way of asking": try the next form. Anything else: give up on this type.
        if (typeof status !== "number" || status < 400 || status >= 500) break;
      }
    }
  }
  if (!answers.length) {
    // Nothing worked: say exactly which requests failed (paths and queries only, never the key).
    const what = attempts.map((a) => `GET ${POWER_CURVE.path}?${a.query} -> ${a.status}`).join("; ");
    throw new Error(`intervals.icu power-curves failed (${what})`);
  }

  // Merge the types: for each window and duration keep the best watts. Each best must belong to a candidate ride.
  const byId = new Map(dated.map((d) => [d.id, d.date]));
  let excluded = 0;
  const out = ranges.map((r, i) => {
    const bests: Best[] = [];
    for (const secs of durations) {
      let best: Best | undefined;
      for (const list of answers) {
        const curve = curveOf(list[i], true);
        const p = curve && pointAt(curve, secs);
        if (!p) continue;
        const date = p.activity === undefined ? undefined : byId.get(p.activity);
        // Not a candidate ride (a duplicate, or no power): leave it out and say so.
        if (!date) { excluded++; continue; }
        if (!best || p.watts > best.watts) best = { secs, watts: p.watts, date, activity_id: p.activity! };
      }
      if (best) bests.push(best);
    }
    return { ...r, bests };
  });
  return {
    windows: out,
    durations_secs: durations,
    source: `athlete power-curves endpoint (one request per sport type, all windows at once), checked against ${dated.length} non-duplicate rides with power`,
    rides_considered: dated.length,
    excluded_efforts: excluded,
    attempts,
  };
}

export async function getPowerCurve(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[] } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
): Promise<PowerCurveResult> {
  const windows = cleanList(args.windows, DEFAULT_WINDOWS, 1, MAX_WINDOW_DAYS, MAX_WINDOWS);
  const durations = cleanList(args.durations, DEFAULT_DURATIONS, 1, MAX_DURATION_SECS, MAX_DURATIONS);
  const today = todayFor(env, now);
  const timeZone = timezoneOf(env);

  // Request 1: all activities of the longest window (one extra day each side, as the weekly summary does).
  const longest = windows[windows.length - 1];
  const data = await getActivities(env, shiftDate(today, -longest), shiftDate(today, 1), fetchFn, POWER_CURVE_ACTIVITY_FIELDS);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");

  return buildPowerCurve(data, windows, durations, today, timeZone, (query) =>
    // Requests 2 and 3 (only when the activities carry no curves): one per sport type.
    intervalsGet(env, `${POWER_CURVE.path}?${query}`, fetchFn));

}
