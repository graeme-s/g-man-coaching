// get_hr_curve (issue #58, wish list item 10): the best SUSTAINED HEART RATE (bpm) the athlete held for 5, 20 and 60 minutes,
// for each window (default last 42 and 90 days), with the date and activity of each best.
// Main use: when intervals.icu changes LTHR by itself (e.g. 161 -> 163), check the new number against history.
// Rough guide ONLY (not a rule): best 20-minute HR x about 0.95 is near LTHR.
//
// Read-only. ONE request to intervals.icu (modelled on powercurve.ts, path b):
//   GET /athlete/{id}/hr-curves?type=<VirtualRide|Ride|Run>&curves=42d,90d
// No KV. A good answer is cached for 1 hour in caches.default. The tool never errors on an upstream problem:
// it answers { hr_curve_unavailable: true } (and caches nothing).
//
// f1/f2/f3: the spec marks these query parameters "required", but power-curves (which works live) is called without them,
// so we do the same. If the real endpoint insists, a 4xx shows up as hr_curve_unavailable and `attempts` says the status.
import { type FetchFn, type IntervalsEnv, intervalsGet, shiftDate, todayFor } from "./intervals";
import { cleanList } from "./powercurve";

export const DEFAULT_WINDOWS = [42, 90];
export const DEFAULT_DURATIONS = [300, 1200, 3600]; // 5, 20 and 60 minutes
export const HR_TYPES = ["VirtualRide", "Ride", "Run"] as const;
export const DEFAULT_TYPE = "VirtualRide";
export const MAX_WINDOW_DAYS = 365;
export const MAX_DURATION_SECS = 6 * 3600;
export const MAX_WINDOWS = 5;
export const MAX_DURATIONS = 10;
const CACHE_SECONDS = 60 * 60;

// ---------------------------------------------------------------------------------------------
// ENDPOINT AND FIELDS USED.
// CONFIRMED from docs/intervals-openapi.json (listAthleteHRCurves, schemas DataCurveSetHRCurve / HRCurve); NOT yet seen in a
// real response. Check these first if a best comes back empty:
//   path  `hr-curves` (the spec's `{ext}` is empty = JSON), query `type` and `curves` ("42d" = past 42 days: CONFIRMED in the
//         spec text; ending today is an ASSUMPTION). If "42d,90d" gets a 4xx, the date-range form "r.<from>.<to>" is tried.
//   answer { list: [HRCurve], activities: { <id>: Activity } } with one list entry per requested curve, in request order
//         (ASSUMPTION, same as power-curves).
//   HRCurve.secs[] (CONFIRMED name) and HRCurve.values[] (CONFIRMED name: bpm) line up by index;
//   HRCurve.activity_id[i] (CONFIRMED name) is the activity that set values[i].
//   Date of a best: activities[<id>].start_date_local, first 10 characters (ASSUMPTION that `activities` is filled in;
//   if not, the best is still returned, just without a date).
// ---------------------------------------------------------------------------------------------
export const HR_CURVE = {
  path: "hr-curves",
  relativeCurve: (days: number) => `${days}d`,
  rangeCurve: (oldest: string, newest: string) => `r.${oldest}.${newest}`,
  list: "list",
  secs: "secs",
  values: "values",
  activityId: "activity_id",
  activities: "activities",
  activityDate: "start_date_local",
} as const;

export interface HrBest { secs: number; bpm: number; date?: string; activity_id?: string }
export interface HrWindow { days: number; from: string; to: string; bests: HrBest[] }
export interface Attempt { query: string; status: number | string }
export interface HrCurveResult {
  type: string;
  windows?: HrWindow[];
  durations_secs: number[];
  attempts?: Attempt[];
  hr_curve_unavailable?: true;
}

type CacheLike = Pick<Cache, "match" | "put"> | null;

// Pure part: one curve (HRCurve) in, the bests at the asked durations out. A duration with no (or zero) value is left out.
export function bestsFromCurve(curve: any, activities: any, durations: number[]): HrBest[] {
  const secs = curve?.[HR_CURVE.secs];
  const values = curve?.[HR_CURVE.values];
  if (!Array.isArray(secs) || !Array.isArray(values)) return [];
  const ids = curve?.[HR_CURVE.activityId];
  const out: HrBest[] = [];
  for (const d of durations) {
    const i = secs.indexOf(d);
    const bpm = values[i];
    if (i < 0 || typeof bpm !== "number" || !(bpm > 0)) continue;
    const raw = Array.isArray(ids) ? ids[i] : undefined;
    const id = raw === undefined || raw === null || raw === "" ? undefined : String(raw);
    const when = id !== undefined ? activities?.[id]?.[HR_CURVE.activityDate] : undefined;
    out.push({
      secs: d, bpm,
      ...(typeof when === "string" && when.length >= 10 ? { date: when.slice(0, 10) } : {}),
      ...(id !== undefined ? { activity_id: id } : {}),
    });
  }
  return out;
}

// Never throws: a failed request gives { hr_curve_unavailable: true } (and is not cached).
export async function getHrCurve(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[]; type?: string } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<HrCurveResult> {
  const windows = cleanList(args.windows, DEFAULT_WINDOWS, 1, MAX_WINDOW_DAYS, MAX_WINDOWS);
  const durations = cleanList(args.durations, DEFAULT_DURATIONS, 1, MAX_DURATION_SECS, MAX_DURATIONS);
  const type = (HR_TYPES as readonly string[]).includes(args.type ?? "") ? args.type! : DEFAULT_TYPE;
  const today = todayFor(env, now);
  const ranges = windows.map((days) => ({ days, from: shiftDate(today, -(days - 1)), to: today }));
  const base = { type, durations_secs: durations };

  const key = new Request(`https://hrcurve.cache.invalid/?today=${today}&type=${type}&windows=${windows.join(",")}&durations=${durations.join(",")}`);
  try {
    const hit = await cache?.match(key);
    if (hit) return await hit.json();
  } catch { /* cache trouble: carry on without it */ }

  // The "42d" form first; only a 4xx (wrong way of asking) retries with date ranges.
  const forms = [
    ranges.map((r) => HR_CURVE.relativeCurve(r.days)),
    ranges.map((r) => HR_CURVE.rangeCurve(r.from, r.to)),
  ];
  const attempts: Attempt[] = [];
  let data: any;
  for (const curves of forms) {
    const query = `type=${type}&curves=${curves.join(",")}`;
    try {
      data = await intervalsGet(env, `${HR_CURVE.path}?${query}`, fetchFn);
      attempts.push({ query, status: 200 });
      break;
    } catch (err) {
      const status = typeof (err as any)?.status === "number" ? (err as any).status : "network error";
      attempts.push({ query, status });
      if (typeof status !== "number" || status < 400 || status >= 500) break;
    }
  }
  const list = Array.isArray(data?.[HR_CURVE.list]) ? data[HR_CURVE.list] : Array.isArray(data) ? data : undefined;
  if (!list) return { ...base, attempts, hr_curve_unavailable: true };

  const result: HrCurveResult = {
    ...base,
    windows: ranges.map((r, i) => ({ ...r, bests: bestsFromCurve(list[i], data?.[HR_CURVE.activities], durations) })),
  };
  try {
    await cache?.put(key, new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }));
  } catch { /* not cached this time: fine */ }
  return result;
}
