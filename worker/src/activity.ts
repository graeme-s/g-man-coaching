// get_activity (issue #22): one activity in detail. Read-only GETs; no KV; nothing stored.
// summariseActivity is a pure mapper (raw intervals.icu record in, tidy summary out).
// getActivityData does the fetching (the activity, the duplicate check, optionally segments).
import {
  type FetchFn, type IntervalsEnv, getActivities, intervalsGetRoot, localDate, shiftDate, todayFor, DEFAULT_TIMEZONE,
} from "./intervals";
import { findDuplicates, sourceOf } from "./duplicates";
import { sortNewestFirst } from "./snapshot";

// ---------------------------------------------------------------------------------------------
// FIELD TABLE: summary name -> intervals.icu field. Every name here is CONFIRMED by the coach
// (real records, 30 Nov 2026) unless marked ASSUMPTION. Missing fields are simply left out.
// ---------------------------------------------------------------------------------------------
const SIMPLE_FIELDS: Array<[out: string, raw: string]> = [
  ["name", "name"],
  ["type", "type"],
  ["moving_time_secs", "moving_time"],
  ["elevation_metres", "total_elevation_gain"],
  ["avg_power_w", "icu_average_watts"],
  ["normalised_power_w", "icu_weighted_avg_watts"],
  // IF is a PERCENTAGE here (82.5 means 0.825), exactly as intervals.icu gives it. Not converted.
  ["intensity_factor_pct", "icu_intensity"],
  ["variability_index", "icu_variability_index"],
  ["training_load", "icu_training_load"],
  ["power_load", "power_load"],
  ["hr_load", "hr_load"],
  ["eftp_w", "icu_rolling_ftp"],
  ["avg_hr", "average_heartrate"],
  ["max_hr", "max_heartrate"],
  ["avg_cadence", "average_cadence"],
  ["decoupling_pct", "decoupling"],
  // Power:HR. CONFIRMED names: icu_efficiency_factor and icu_power_hr (both returned if present).
  ["efficiency_factor", "icu_efficiency_factor"],
  ["power_hr", "icu_power_hr"],
  ["wbal_max_depletion_joules", "icu_max_wbal_depletion"],
  ["joules_above_ftp", "icu_joules_above_ftp"],
  ["interval_summary", "interval_summary"], // array of strings, e.g. "2x 7m16s 251w"
  // ASSUMPTION: names for rider-logged fields (not seen in a real record yet): icu_rpe, feel, description.
  ["rpe", "icu_rpe"],
  ["feel", "feel"],
  ["notes", "description"],
];
// Distance in metres. ASSUMPTION: icu_distance (as the snapshot uses), else distance.
const DISTANCE_FIELDS = ["icu_distance", "distance"];
// Segments. CONFIRMED: the endpoint GET /activity/{id}/segments exists and gives each effort's NAME. The other effort
// fields (time, power, HR) came back missing from the real answer, so their real names are still unknown: we try many
// candidates, also one level down inside nested objects (see EFFORT_NESTED). For the next live test, get_activity with
// detail "full" also returns the first 5 raw entries as `segments_raw`, which will show the real shape.
export const SEGMENTS_PATH = (id: string | number) => `activity/${id}/segments`;
const EFFORT_LISTS = ["efforts", "segment_efforts"];
const EFFORT_NESTED = ["effort", "segment_effort", "stats", "segment"];
const EFFORT_FIELDS = {
  name: ["name", "segment_name"],
  time_secs: ["elapsed_time", "moving_time", "time", "duration", "secs"],
  avg_watts: ["average_watts", "avg_watts", "watts", "icu_average_watts", "average_power"],
  avg_hr: ["average_heartrate", "avg_hr", "heartrate", "average_hr"],
};
// How many raw segment entries get_activity "full" shows.
export const SEGMENTS_RAW_LIMIT = 5;

const first = (o: any, names: string[]) => names.map((n) => o?.[n]).find((v) => v !== undefined && v !== null);
// Like `first`, but if the effort itself has none of the names, look inside its nested objects (effort, stats...).
const firstDeep = (o: any, names: string[]) =>
  first(o, names) ?? EFFORT_NESTED.map((k) => first(o?.[k], names)).find((v) => v !== undefined);

// A race is detected by NAME: the `race` field is false even for races (coach, 30 Nov).
export const isRaceName = (name: unknown): boolean =>
  typeof name === "string" && /race:|zwift racing league/i.test(name);

export interface DuplicateInfo { isDuplicate: boolean; duplicateOf?: unknown }

// Pure mapper. Fields the record lacks are left out (undefined; the tool layer strips empties).
export function summariseActivity(raw: any, dup: DuplicateInfo) {
  const out: Record<string, unknown> = {};
  for (const [name, field] of SIMPLE_FIELDS) out[name] = raw?.[field];
  out.id = raw?.id;
  out.start_local = raw?.start_date_local; // already the athlete's local time
  out.distance_metres = first(raw, DISTANCE_FIELDS);
  // Power zone time: icu_zone_times is [{id, secs}]. HR zone time: array of seconds, zone 1 first.
  // CONFIRMED real ids: "Z1".."Z7" plus "SS" (sweet spot, which overlaps the zones and is NOT a zone). Zones come out as
  // numbers 1..7; SS goes to its own field, next to the sweet spot range (% of FTP).
  if (Array.isArray(raw?.icu_zone_times)) {
    const zones: Array<{ zone: number; secs: unknown }> = [];
    for (const z of raw.icu_zone_times) {
      const m = /^Z?(\d+)$/i.exec(String(z?.id));
      if (m) zones.push({ zone: Number(m[1]), secs: z?.secs });
      else if (String(z?.id).toUpperCase() === "SS") out.sweet_spot_secs = z?.secs;
    }
    out.power_zone_times = zones;
  }
  if (raw?.icu_sweet_spot_min != null || raw?.icu_sweet_spot_max != null) {
    out.sweet_spot_pct = { min: raw.icu_sweet_spot_min, max: raw.icu_sweet_spot_max };
  }
  out.hr_zone_times_secs = raw?.icu_hr_zone_times;
  out.source = sourceOf(raw);
  out.is_duplicate = dup.isDuplicate;
  out.duplicate_of = dup.isDuplicate ? dup.duplicateOf : undefined;
  out.is_race = isRaceName(raw?.name);
  return out;
}

// The first few raw entries of a segments response, as received, so the real shape can be read. A bare array is cut to
// SEGMENTS_RAW_LIMIT; an object holding the list under efforts / segment_efforts has that list cut; anything else is returned whole.
export function capSegmentsRaw(data: any): unknown {
  if (Array.isArray(data)) return data.slice(0, SEGMENTS_RAW_LIMIT);
  const key = EFFORT_LISTS.find((k) => Array.isArray(data?.[k]));
  return key ? { ...data, [key]: data[key].slice(0, SEGMENTS_RAW_LIMIT) } : data;
}

// Map the segments response to [{name, time_secs, avg_watts, avg_hr}].
export function mapSegments(data: any) {
  const list = Array.isArray(data) ? data : EFFORT_LISTS.map((k) => data?.[k]).find(Array.isArray);
  if (!Array.isArray(list)) throw new Error("unexpected segments response");
  return list.map((e: any) => ({
    name: firstDeep(e, EFFORT_FIELDS.name),
    time_secs: firstDeep(e, EFFORT_FIELDS.time_secs),
    avg_watts: firstDeep(e, EFFORT_FIELDS.avg_watts),
    avg_hr: firstDeep(e, EFFORT_FIELDS.avg_hr),
  }));
}

// Duplicate flag for `target`, from nearby activities (the target itself is always in the list).
function duplicateInfo(target: any, nearby: any[]): DuplicateInfo {
  const others = nearby.filter((a) => a && String(a.id) !== String(target.id));
  const flag = findDuplicates([...others, target]).find((f) => String(f.id) === String(target.id));
  return flag ? { isDuplicate: true, duplicateOf: flag.duplicate_of } : { isDuplicate: false };
}

// Fetch one activity. id "latest" = newest non-duplicate in the last 14 days (one list call).
// Any other id = GET the activity (ASSUMPTION: GET /activity/{id}) plus a +/-1 day list for the duplicate check.
// Returns undefined when there is no activity (latest only).
export async function getActivityData(
  env: IntervalsEnv, id: string, now: Date, fetchFn?: FetchFn,
): Promise<{ raw: any; dup: DuplicateInfo } | undefined> {
  if (id === "latest") {
    const today = todayFor(env, now);
    const list = await getActivities(env, shiftDate(today, -14), today, fetchFn);
    if (!Array.isArray(list)) throw new Error("Unexpected response from intervals.icu");
    const flagged = new Map(findDuplicates(list).map((f) => [String(f.id), f.duplicate_of]));
    const raw = sortNewestFirst(list.filter((a) => !flagged.has(String(a?.id))))[0];
    return raw && { raw, dup: duplicateInfo(raw, list) };
  }
  const raw = await intervalsGetRoot(env, `activity/${encodeURIComponent(id)}`, fetchFn);
  const day = typeof raw?.start_date_local === "string" ? raw.start_date_local.slice(0, 10) : localDate(now, env.TIMEZONE || DEFAULT_TIMEZONE);
  const nearby = await getActivities(env, shiftDate(day, -1), shiftDate(day, 1), fetchFn);
  return { raw, dup: duplicateInfo(raw, Array.isArray(nearby) ? nearby : []) };
}

// One segments call, only if the record says it has segments. Any failure = unavailable, never an error.
export async function getSegments(env: IntervalsEnv, raw: any, fetchFn?: FetchFn) {
  if (raw?.has_segments !== true || raw?.id === undefined) return {};
  try {
    return { segments: mapSegments(await intervalsGetRoot(env, SEGMENTS_PATH(raw.id), fetchFn)) };
  } catch {
    return { segments_unavailable: true };
  }
}

// For get_activity detail "full": the raw segments answer (first 5 entries), for diagnosing the real shape.
// Only when the record says it has segments. A failure is reported as text, never thrown.
export async function getSegmentsRaw(env: IntervalsEnv, raw: any, fetchFn?: FetchFn) {
  if (raw?.has_segments !== true || raw?.id === undefined) return {};
  try {
    return { segments_raw: capSegmentsRaw(await intervalsGetRoot(env, SEGMENTS_PATH(raw.id), fetchFn)) };
  } catch (err) {
    return { segments_raw_error: (err as Error).message };
  }
}
