// Interval stats helper (shared by get_activity best_efforts #49, get_activity_window #46 and segment stats #47).
// Asks intervals.icu for ITS OWN numbers (average and max HR, decoupling, average power) for part of one activity.
// ONE read-only GET: /api/v1/activity/{id}/interval-stats?start_index=..&end_index=.. (answer = one Interval object).
// Nothing is stored and no cache is used here: the callers cache their own finished answers.
//
// FIELD TABLE. Names are from the OpenAPI `Interval` schema (docs/intervals-openapi.json). Not yet seen in a live
// answer, so these are ASSUMPTIONS until the coach has checked a real call:
//   average_heartrate / max_heartrate (bpm), decoupling (%, positive = drift), average_watts (W).
// ASSUMPTION: end_index is INCLUDED, like segment efforts (CONFIRMED live: indices 10 to 69 = 60 s at 1 Hz).
// ASSUMPTION: a stream index is one second (Zwift data is 1 Hz, CONFIRMED). With the time stream the conversion is exact.
import { type FetchFn, type IntervalsEnv, intervalsGetRoot } from "./intervals";

export const INTERVAL_STATS_PATH = (id: string | number, startIndex: number, endIndex: number) =>
  `activity/${encodeURIComponent(String(id))}/interval-stats?start_index=${startIndex}&end_index=${endIndex}`;

export interface IntervalStats { avg_hr?: number; max_hr?: number; decoupling_pct?: number; avg_power_w?: number }

// Seconds from the ride start -> stream indices, END INCLUDED. 0..60 s gives indices 0..59 (60 samples).
// `time` is the activity's time stream if you have it (exact); without it one sample per second is assumed.
// Returns undefined if the window is empty or not a sensible number.
export function secondsToIndices(startSecs: number, endSecs: number, time?: number[]): { start_index: number; end_index: number } | undefined {
  if (!(startSecs >= 0) || !(endSecs > startSecs)) return undefined;
  if (!time?.length) return { start_index: Math.round(startSecs), end_index: Math.max(Math.round(endSecs) - 1, Math.round(startSecs)) };
  // First sample at or after start, last sample before end (the time stream only goes up).
  let lo = 0, hi = time.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (time[m] < startSecs) lo = m + 1; else hi = m; }
  let e = lo;
  while (e + 1 < time.length && time[e + 1] < endSecs) e++;
  return lo < time.length ? { start_index: lo, end_index: e } : undefined;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const r1 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);

// Pure mapper: the raw Interval object in, tidy numbers out. Throws if the answer is not an object.
// An HR of 0 means "no heart rate" and is left out.
export function mapIntervalStats(data: any): IntervalStats {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("unexpected interval-stats response");
  const hr = num(data.average_heartrate), max = num(data.max_heartrate);
  return {
    avg_hr: hr && hr > 0 ? r1(hr) : undefined,
    max_hr: max && max > 0 ? r1(max) : undefined,
    decoupling_pct: r1(num(data.decoupling)),
    avg_power_w: r1(num(data.average_watts)),
  };
}

// By stream index. Throws on any HTTP error or odd answer (callers decide the fallback).
export async function getIntervalStats(env: IntervalsEnv, id: string | number, startIndex: number, endIndex: number, fetchFn?: FetchFn): Promise<IntervalStats> {
  return mapIntervalStats(await intervalsGetRoot(env, INTERVAL_STATS_PATH(id, startIndex, endIndex), fetchFn));
}

// By seconds from the ride start (the convenient form for #46 and anything that thinks in time).
export async function getIntervalStatsSecs(env: IntervalsEnv, id: string | number, startSecs: number, endSecs: number, fetchFn?: FetchFn, time?: number[]): Promise<IntervalStats> {
  const idx = secondsToIndices(startSecs, endSecs, time);
  if (!idx) throw new Error("window is not usable");
  return getIntervalStats(env, id, idx.start_index, idx.end_index, fetchFn);
}

// ---------------------------------------------------------------------------------------------
// FULL DETAIL (issues #46 and #47): the richer set of numbers intervals.icu works out for a stretch of a ride.
// Same ONE GET as above, but more fields are kept. Field names are from the OpenAPI `Interval` schema
// (docs/intervals-openapi.json); like the table at the top they are ASSUMPTIONS until the coach has seen a live answer.
// Units ASSUMED (the file does not state them): intensity = % of FTP (82 means 0.82, like icu_intensity), wbal_* = joules
// of W' balance, joules = work done, average_gradient = %, total_elevation_gain = metres, zone = power zone number.
//   average_watts (W), weighted_average_watts (normalised power, W), max_watts (W), average_watts_kg (W/kg),
//   intensity, training_load, joules, joules_above_ftp, min_heartrate / average_heartrate / max_heartrate (bpm),
//   decoupling (%), wbal_start, wbal_end, average_cadence (rpm), zone, average_gradient, total_elevation_gain,
//   distance (m), moving_time (s), elapsed_time (s).
// A field the answer lacks (or a heart rate of 0 = no sensor) is simply left out.
// ---------------------------------------------------------------------------------------------
export interface IntervalDetail {
  avg_power_w?: number; normalised_power_w?: number; avg_hr?: number; max_hr?: number; decoupling_pct?: number;
  max_watts?: number; average_watts_kg?: number; intensity?: number; training_load?: number;
  joules?: number; joules_above_ftp?: number; min_heartrate?: number;
  wbal_start?: number; wbal_end?: number; average_cadence?: number; zone?: number;
  average_gradient?: number; total_elevation_gain?: number;
  distance_metres?: number; duration_secs?: number;
}

const r2 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 100) / 100);
const positive = (v: number | undefined) => (v !== undefined && v > 0 ? v : undefined);

// Pure mapper: raw Interval object in, tidy numbers out. Throws if the answer is not an object.
export function mapIntervalDetail(data: any): IntervalDetail {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("unexpected interval-stats response");
  return {
    avg_power_w: r1(num(data.average_watts)),
    normalised_power_w: r1(num(data.weighted_average_watts)),
    avg_hr: r1(positive(num(data.average_heartrate))),
    max_hr: r1(positive(num(data.max_heartrate))),
    decoupling_pct: r1(num(data.decoupling)),
    max_watts: num(data.max_watts),
    average_watts_kg: r2(num(data.average_watts_kg)),
    intensity: r1(num(data.intensity)),
    training_load: r1(num(data.training_load)),
    joules: num(data.joules),
    joules_above_ftp: num(data.joules_above_ftp),
    min_heartrate: positive(num(data.min_heartrate)),
    wbal_start: num(data.wbal_start),
    wbal_end: num(data.wbal_end),
    average_cadence: r1(num(data.average_cadence)),
    zone: num(data.zone),
    average_gradient: r1(num(data.average_gradient)),
    total_elevation_gain: r1(num(data.total_elevation_gain)),
    distance_metres: r1(num(data.distance)),
    duration_secs: num(data.elapsed_time) ?? num(data.moving_time),
  };
}

// By stream index, full detail. Throws on any HTTP error or odd answer (callers decide the fallback).
export async function getIntervalDetail(env: IntervalsEnv, id: string | number, startIndex: number, endIndex: number, fetchFn?: FetchFn): Promise<IntervalDetail> {
  return mapIntervalDetail(await intervalsGetRoot(env, INTERVAL_STATS_PATH(id, startIndex, endIndex), fetchFn));
}
