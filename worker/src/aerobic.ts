// get_aerobic_efficiency (issue #51): "what is my heart rate at a given power, and is it falling?"
// It compares heart rate (bpm) at 150, 175, 200 and 225 W over the last N days with the N days before that.
// A LOWER heart rate at the same power means better aerobic fitness.
//
// Read-only GETs, no KV. TWO requests (one per window, asked in parallel) to intervals.icu
// GET /athlete/{id}/power-hr-curve. (No KV.)
// If either request fails the tool does NOT error: it answers { aerobic_efficiency_unavailable: true }.
//
// INDOOR RULE: the endpoint's own `filters` (ActivityFilter) has no "has a power stream" test, and its operator /
// value format is not described in the spec, so no filter is sent. Instead we ask for type=VirtualRide (the ticket's
// choice: Zwift rides). A curve is made of power/HR pairs, so only rides with a power stream can contribute; a
// HealthFit copy of a ride has no watts stream and therefore adds nothing. The athlete has no outdoor power meter, so
// "has power" means indoor. `type` and `trainer` are never used to DECIDE indoor beyond that request parameter.
import { type FetchFn, type IntervalsEnv, intervalsGet, shiftDate, todayFor } from "./intervals";
import { clampDays, finiteOrNull } from "./util";

export const DEFAULT_WINDOW_DAYS = 28;
export const MAX_WINDOW_DAYS = 180;
export const BUCKET_WATTS = [150, 175, 200, 225] as const;
export const MIN_MINUTES = 10; // a bucket with less data than this is ignored

// ---------------------------------------------------------------------------------------------
// ENDPOINT AND FIELDS USED.
// CONFIRMED from the OpenAPI spec (docs/intervals-openapi.json, getPowerHRCurve, schema PowerHRCurve: names, `start`, `end` inclusive, `type`);
// NOT yet seen in a real response, so the kept ASSUMPTIONS below are what to check first if a bucket comes back empty.
//   GET /athlete/{id}/power-hr-curve?start=<local date>&end=<local date, inclusive>&type=VirtualRide
//   Answer: { minWatts, maxWatts, bucketSize, bpm[], cadence[], minutes[], lthr, max_hr, ftp }
//   (Live 3 Dec 2026: bpm rises with watts, 175 W 136 bpm, 200 W 150 bpm; `minutes` are whole numbers.)
//   KEPT ASSUMPTION (the spec does not say): bpm[i] and minutes[i] describe the power bucket that STARTS at minWatts + i * bucketSize
//               (so with minWatts 0 and bucketSize 25, index 6 = 150 to 174 W). The bucket used for a target of
//               175 W is the one that contains 175 W: index floor((175 - minWatts) / bucketSize).
//   KEPT ASSUMPTION (spec: integer array, no meaning given): `minutes` is whole minutes spent in that bucket; an empty bucket has bpm 0 or null or minutes 0.
//   Not an API question: the "flat" band (FLAT_BPM, 2 bpm) is our own choice, not agreed with the coach.
// ---------------------------------------------------------------------------------------------
export const CURVE = {
  path: "power-hr-curve",
  type: "VirtualRide",
  minWatts: "minWatts",
  bucketSize: "bucketSize",
  bpm: "bpm",
  minutes: "minutes",
} as const;

// A change of this many bpm or less (either way) is "flat". Our own choice (not agreed with the coach): 2 bpm.
export const FLAT_BPM = 2;

export type Direction = "down" | "up" | "flat";
export interface Reading { bpm: number; minutes: number }
export interface Bucket {
  watts: number;
  current?: Reading; // last N days; left out when under MIN_MINUTES of data
  previous?: Reading; // the N days before; left out when under MIN_MINUTES of data
  change_bpm?: number; // current minus previous; negative = heart rate fell = fitter. Only when both exist
  direction?: Direction; // down = heart rate fell (better), up = rose (worse), flat = within FLAT_BPM
}
export interface WindowRange { from: string; to: string }
export interface AerobicResult {
  window_days: number;
  current_window: WindowRange;
  previous_window: WindowRange;
  min_minutes: number;
  buckets?: Bucket[];
  aerobic_efficiency_unavailable?: true;
}


// Heart rate and minutes of the bucket that contains `watts`, or undefined when there is not enough data
// (no such bucket, an empty bucket, or under MIN_MINUTES minutes).
export function readBucket(curve: any, watts: number): Reading | undefined {
  const minW = finiteOrNull(curve?.[CURVE.minWatts]);
  const size = finiteOrNull(curve?.[CURVE.bucketSize]);
  const bpm = curve?.[CURVE.bpm];
  const minutes = curve?.[CURVE.minutes];
  if (minW === null || size === null || size <= 0 || !Array.isArray(bpm) || !Array.isArray(minutes)) return undefined;
  const i = Math.floor((watts - minW) / size);
  if (i < 0) return undefined;
  const hr = finiteOrNull(bpm[i]);
  const mins = finiteOrNull(minutes[i]);
  if (hr === null || hr <= 0 || mins === null || mins < MIN_MINUTES) return undefined;
  return { bpm: Math.round(hr), minutes: Math.round(mins) };
}

// Pure part: two curves in, the four buckets out.
export function buildBuckets(current: any, previous: any): Bucket[] {
  return BUCKET_WATTS.map((watts) => {
    const b: Bucket = { watts };
    const c = readBucket(current, watts);
    const p = readBucket(previous, watts);
    if (c) b.current = c;
    if (p) b.previous = p;
    if (c && p) {
      b.change_bpm = c.bpm - p.bpm;
      b.direction = Math.abs(b.change_bpm) <= FLAT_BPM ? "flat" : b.change_bpm < 0 ? "down" : "up";
    }
    return b;
  });
}

export const cleanWindowDays = (v: unknown) => clampDays(v, DEFAULT_WINDOW_DAYS, 1, MAX_WINDOW_DAYS);

// Never throws: a failed request gives { aerobic_efficiency_unavailable: true }.
export async function getAerobicEfficiency(
  env: IntervalsEnv,
  args: { window_days?: number } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
): Promise<AerobicResult> {
  const n = cleanWindowDays(args.window_days);
  const today = todayFor(env, now);
  const current_window = { from: shiftDate(today, -(n - 1)), to: today };
  const previous_window = { from: shiftDate(today, -(2 * n - 1)), to: shiftDate(today, -n) };
  const base = { window_days: n, current_window, previous_window, min_minutes: MIN_MINUTES };

  const ask = (w: WindowRange) =>
    intervalsGet(env, `${CURVE.path}?start=${w.from}&end=${w.to}&type=${CURVE.type}`, fetchFn);
  try {
    const [cur, prev] = await Promise.all([ask(current_window), ask(previous_window)]);
    if (!cur || typeof cur !== "object" || !prev || typeof prev !== "object") throw new Error("unexpected answer");
    return { ...base, buckets: buildBuckets(cur, prev) };
  } catch {
    return { ...base, aerobic_efficiency_unavailable: true };
  }
}
