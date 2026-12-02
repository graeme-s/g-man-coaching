// get_activity_window (issues #26 and #46): stats for part of one ride, picked by seconds from the start or by a distance range.
// Read-only GETs, no KV; the answer is cached for 1 hour in caches.default.
//
// Two layers:
//   1. PURE MATHS (sliceWindow, windowStats): streams in, numbers out. Measured by test/window.bench.test.ts.
//   2. getActivityWindow: fetches the streams (always: they give the exact sample positions and are the fallback), then asks
//      intervals.icu for ITS OWN numbers for that stretch (GET .../interval-stats, src/intervalstats.ts, TWO requests in all).
//      Where interval-stats has a number it replaces the streams number and `source` is "interval-stats". If that call fails
//      the streams numbers are returned with `source` "streams (fallback)" (and that answer is not cached).
import { type FetchFn, type IntervalsEnv, intervalsGetRoot } from "./intervals";
import { type IntervalDetail, getIntervalDetail } from "./intervalstats";

// ---------------------------------------------------------------------------------------------
// FIELD TABLE. CONFIRMED by a live call (1 Dec 2026): the streams call and the single-activity endpoint /activity/{id}
// work and returned real data; a Zwift ride's stream_types are time, watts, cadence, heartrate, distance, altitude,
// latlng, velocity_smooth, torque. Items still marked ASSUMPTION below were not separately checked.
// ---------------------------------------------------------------------------------------------
export const STREAMS = {
  // CONFIRMED (worked live): GET /api/v1/activity/{id}/streams?types=... (API root, like get_activity) with ONE call for all four streams.
  path: (id: string) => `activity/${encodeURIComponent(id)}/streams?types=time,watts,heartrate,distance`,
  // ASSUMPTION: the answer is an array of { type, data: number[] }. An object keyed by type is accepted too
  // ({ watts: [...] } or { watts: { data: [...] } }).
  // CONFIRMED (stream_types of a real Zwift ride): stream names (type values) are these:
  time: "time",           // seconds from the start of the activity
  power: "watts",         // watts
  hr: "heartrate",        // bpm
  distance: "distance",   // metres from the start, never going down
} as const;

export type Unit = "seconds" | "metres";
export const MIN_WINDOW_SECS = 60; // shorter windows are too noisy for NP and decoupling
const NP_SECS = 30;                // normalised power uses a 30 s rolling average of power
const CACHE_SECONDS = 60 * 60;

// A tool error with a clear message for the person asking (shown as "Error: ...").
export class WindowError extends Error {}

export interface Streams { time?: number[]; watts?: number[]; heartrate?: number[]; distance?: number[] }

// Accept both response shapes and return the four streams we use.
export function parseStreams(data: any): Streams {
  const out: Streams = {};
  const grab = (type: string, raw: any) => {
    const arr = Array.isArray(raw) ? raw : raw?.data;
    if (!Array.isArray(arr)) return;
    if (type === STREAMS.time) out.time = arr;
    else if (type === STREAMS.power) out.watts = arr;
    else if (type === STREAMS.hr) out.heartrate = arr;
    else if (type === STREAMS.distance) out.distance = arr;
  };
  if (Array.isArray(data)) for (const s of data) grab(String(s?.type), s);
  else if (data && typeof data === "object") for (const [type, raw] of Object.entries(data)) grab(type, raw);
  else throw new WindowError("Unexpected streams response from intervals.icu");
  return out;
}

const NUM = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0); // gaps count as 0

// First index whose value is >= x (the arrays only go up).
function lowerBound(a: number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

export interface Slice { lo: number; hi: number; time: number[]; startSecs: number; endSecs: number; ride: { secs: number; metres?: number } }

// Work out which samples are in the window (from index lo up to, not including, hi).
//   seconds: start <= time < end            (end left out, so 0..60 is exactly 60 s at 1 Hz)
//   metres:  start <= distance <= end       (end included, so "to the finish" works)
// `end` undefined = end of the ride. Throws WindowError for windows outside the ride or too short.
export function sliceWindow(s: Streams, unit: Unit, start: number, end?: number): Slice {
  const n = s.time?.length ?? s.watts?.length ?? s.heartrate?.length ?? 0;
  if (!n) throw new WindowError("This activity has no stream data (no time, power or heart rate)");
  // No time stream: assume one sample per second (index = seconds).
  const time = s.time ?? Array.from({ length: n }, (_, i) => i);
  const step = n > 1 ? Math.max(time[n - 1] - time[n - 2], 1) : 1;
  const rideSecs = time[n - 1] + step;
  const rideMetres = s.distance?.length ? s.distance[Math.min(s.distance.length, n) - 1] : undefined;
  const ride = { secs: rideSecs, metres: rideMetres };
  if (!(start >= 0)) throw new WindowError("start must be 0 or more");

  let lo: number, hi: number;
  if (unit === "metres") {
    if (!s.distance || !s.distance.length) throw new WindowError("This activity has no distance stream, so a window in metres isn't possible. Use unit \"seconds\".");
    const d = s.distance.slice(0, n);
    const to = end ?? rideMetres!;
    if (!(to > start)) throw new WindowError("end must be after start");
    if (start > rideMetres! || to > rideMetres! + 1) throw new WindowError(`Window ${start}-${to} m is outside the ride (0-${Math.round(rideMetres!)} m)`);
    lo = lowerBound(d, start);
    hi = lowerBound(d, to + 1e-9); // inclusive of `to`
  } else {
    const to = end ?? rideSecs;
    if (!(to > start)) throw new WindowError("end must be after start");
    if (start >= rideSecs || to > rideSecs + step) throw new WindowError(`Window ${start}-${to} s is outside the ride (0-${Math.round(rideSecs)} s)`);
    lo = lowerBound(time, start);
    hi = lowerBound(time, to);
  }
  if (hi <= lo) throw new WindowError("No samples in that window");
  const startSecs = time[lo];
  const endSecs = time[hi - 1] + step;
  if (endSecs - startSecs < MIN_WINDOW_SECS) throw new WindowError(`Window is ${Math.round(endSecs - startSecs)} s long; it must be at least ${MIN_WINDOW_SECS} s`);
  return { lo, hi, time, startSecs, endSecs, ride };
}

// One value per second for the window. If the samples are already 1 s apart they are used as they are;
// otherwise each second takes the latest sample at or before it (a pause just repeats the last value).
function oneHz(time: number[], values: number[], lo: number, hi: number, startSecs: number, endSecs: number): number[] {
  let regular = true;
  for (let i = lo + 1; i < hi; i++) if (time[i] - time[i - 1] !== 1) { regular = false; break; }
  if (regular && hi - lo === Math.round(endSecs - startSecs)) return values.slice(lo, hi).map(NUM);
  const out: number[] = [];
  let j = lo;
  for (let t = startSecs; t < endSecs; t++) {
    while (j + 1 < hi && time[j + 1] <= t) j++;
    out.push(NUM(values[j]));
  }
  return out;
}

const mean = (a: number[]) => a.reduce((t, v) => t + v, 0) / a.length;

// Normalised power: 30 s rolling average of power, each value to the 4th power, averaged, then the 4th root.
// With fewer than 30 s of data it is just the average power.
export function normalisedPower(watts: number[]): number {
  if (watts.length < NP_SECS) return mean(watts);
  let sum = 0, fourth = 0, count = 0;
  for (let i = 0; i < watts.length; i++) {
    sum += watts[i];
    if (i >= NP_SECS) sum -= watts[i - NP_SECS];
    if (i >= NP_SECS - 1) { const r = sum / NP_SECS; fourth += r ** 4; count++; }
  }
  return (fourth / count) ** 0.25;
}

// Average of heart-rate samples above 0 (0 = sensor dropout, left out). Undefined when there is no HR.
const avgHr = (hr: number[]) => { const v = hr.filter((x) => x > 0); return v.length ? mean(v) : undefined; };

const r1 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);
const r2 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 100) / 100);

export interface WindowResult {
  unit: Unit;
  start_secs: number; end_secs: number; duration_secs: number;
  start_metres?: number; end_metres?: number; distance_metres?: number;
  ride_duration_secs: number; ride_distance_metres?: number;
  avg_power_w?: number; normalised_power_w?: number;
  avg_hr?: number; max_hr?: number;
  power_hr?: number;
  decoupling_pct?: number; first_half_power_hr?: number; second_half_power_hr?: number;
}

// What the answer adds when interval-stats worked (names from the OpenAPI Interval schema; see the table in
// src/intervalstats.ts, ASSUMPTIONS until seen live). `source` says which path made the numbers.
export type WindowExtras = Pick<IntervalDetail,
  "max_watts" | "average_watts_kg" | "intensity" | "training_load" | "joules" | "joules_above_ftp" | "min_heartrate" |
  "wbal_start" | "wbal_end" | "average_cadence" | "zone" | "average_gradient" | "total_elevation_gain">;
export type WindowSource = "interval-stats" | "streams (fallback)";

// A slice picked by SAMPLE INDEX instead of by seconds or metres (used for segments, whose start_index and end_index
// are positions in the streams). Both ends are INCLUDED: index 0 to 59 is 60 samples, so 60 s at 1 Hz.
// Out-of-range ends are pulled back to the ride; returns undefined when nothing usable is left.
// Unlike sliceWindow there is no 60 s minimum: a 30 s segment is still worth reporting.
export function sliceByIndex(s: Streams, startIndex: number, endIndex: number): Slice | undefined {
  const n = s.time?.length ?? s.watts?.length ?? s.heartrate?.length ?? 0;
  if (!n || !Number.isInteger(startIndex) || !Number.isInteger(endIndex)) return undefined;
  const lo = Math.max(startIndex, 0);
  const hi = Math.min(endIndex, n - 1) + 1; // +1: the end sample is included
  if (hi <= lo) return undefined;
  const time = s.time ?? Array.from({ length: n }, (_, i) => i);
  const step = n > 1 ? Math.max(time[n - 1] - time[n - 2], 1) : 1;
  const rideMetres = s.distance?.length ? s.distance[Math.min(s.distance.length, n) - 1] : undefined;
  return { lo, hi, time, startSecs: time[lo], endSecs: time[hi - 1] + step, ride: { secs: time[n - 1] + step, metres: rideMetres } };
}

// All the numbers for a window. Power fields are left out when there is no power stream; HR still works.
export function windowStats(s: Streams, unit: Unit, start: number, end?: number): WindowResult {
  return statsForSlice(s, unit, sliceWindow(s, unit, start, end));
}

// The same numbers for a slice that is already worked out (by sliceWindow or sliceByIndex).
// `decoupling: false` skips the first-half / second-half comparison (too noisy for short windows).
export function statsForSlice(s: Streams, unit: Unit, slice: Slice, opts: { decoupling?: boolean } = {}): WindowResult {
  const { lo, hi, time, startSecs, endSecs, ride } = slice;
  const out: WindowResult = {
    unit, start_secs: startSecs, end_secs: endSecs, duration_secs: endSecs - startSecs,
    ride_duration_secs: ride.secs, ride_distance_metres: r1(ride.metres),
  };
  if (s.distance && s.distance.length >= hi) {
    out.start_metres = r1(s.distance[lo]);
    out.end_metres = r1(s.distance[hi - 1]);
    out.distance_metres = r1(s.distance[hi - 1] - s.distance[lo]);
  }
  const watts = s.watts?.length ? oneHz(time, s.watts, lo, hi, startSecs, endSecs) : undefined;
  const hr = s.heartrate?.length ? oneHz(time, s.heartrate, lo, hi, startSecs, endSecs) : undefined;
  // Power:HR = average power / average HR.
  if (watts) { out.avg_power_w = r1(mean(watts)); out.normalised_power_w = r1(normalisedPower(watts)); }
  if (hr) { out.avg_hr = r1(avgHr(hr)); out.max_hr = hr.length ? Math.max(...hr) || undefined : undefined; }
  if (watts && hr) {
    const efOf = (w: number[], h: number[]) => { const a = avgHr(h); return a ? mean(w) / a : undefined; };
    out.power_hr = r2(efOf(watts, hr));
    // Decoupling: Pw:HR of the first half vs the second half. Positive = drift (HR rising for the same power).
    const mid = Math.floor(watts.length / 2);
    const ef1 = efOf(watts.slice(0, mid), hr.slice(0, mid));
    const ef2 = efOf(watts.slice(mid), hr.slice(mid));
    if (opts.decoupling !== false && ef1 && ef2) {
      out.first_half_power_hr = r2(ef1);
      out.second_half_power_hr = r2(ef2);
      out.decoupling_pct = r1(((ef1 - ef2) / ef1) * 100);
    }
  }
  return out;
}

// Put intervals.icu's own numbers over the streams numbers (only where it has a value). The streams-only fields
// (power_hr and the two half values) stay as they are. Pure.
const EXTRA_KEYS = ["max_watts", "average_watts_kg", "intensity", "training_load", "joules", "joules_above_ftp", "min_heartrate",
  "wbal_start", "wbal_end", "average_cadence", "zone", "average_gradient", "total_elevation_gain"] as const;
export function mergeIntervalDetail(base: WindowResult, d: IntervalDetail): WindowResult & WindowExtras {
  const out: WindowResult & WindowExtras = { ...base };
  if (d.avg_power_w !== undefined) out.avg_power_w = d.avg_power_w;
  if (d.normalised_power_w !== undefined) out.normalised_power_w = d.normalised_power_w;
  if (d.avg_hr !== undefined) out.avg_hr = d.avg_hr;
  if (d.max_hr !== undefined) out.max_hr = d.max_hr;
  if (d.decoupling_pct !== undefined) out.decoupling_pct = d.decoupling_pct;
  for (const k of EXTRA_KEYS) if (d[k] !== undefined) (out as any)[k] = d[k];
  return out;
}

type CacheLike = Pick<Cache, "match" | "put"> | null;

export async function getActivityWindow(
  env: IntervalsEnv,
  args: { id: string; start?: number; end?: number; unit?: Unit },
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<WindowResult & WindowExtras & { id: string; source: WindowSource }> {
  const id = String(args.id ?? "").trim();
  if (!id || id === "latest") throw new WindowError("An activity id is needed (get_activity with \"latest\" gives the id)");
  const unit: Unit = args.unit === "metres" ? "metres" : "seconds";
  const start = args.start ?? 0;

  // Cache for 1 hour, keyed by activity + window + unit (the key is a made-up URL; nothing is fetched from it).
  const key = new Request(`https://window.cache.invalid/?id=${encodeURIComponent(id)}&start=${start}&end=${args.end ?? ""}&unit=${unit}`);
  const hit = await cache?.match(key);
  if (hit) return hit.json();

  const streams = parseStreams(await intervalsGetRoot(env, STREAMS.path(id), fetchFn));
  // The streams give the exact sample positions (a time index is not always a second) and the fallback numbers.
  const slice = sliceWindow(streams, unit, start, args.end);
  const base = statsForSlice(streams, unit, slice);
  let result: WindowResult & WindowExtras & { id: string; source: WindowSource };
  try {
    // End index is INCLUDED by interval-stats, and slice.hi is one past the last sample, so hi - 1.
    result = { id, ...mergeIntervalDetail(base, await getIntervalDetail(env, id, slice.lo, slice.hi - 1, fetchFn)), source: "interval-stats" };
  } catch {
    // Any failure (HTTP error, odd answer): today's streams maths. Not cached, so the next call tries interval-stats again.
    return { id, ...base, source: "streams (fallback)" };
  }

  await cache?.put(key, new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
  }));
  return result;
}
