// get_activity (issue #22): one activity in detail. Read-only GETs; no KV; nothing stored.
// summariseActivity is a pure mapper (raw intervals.icu record in, tidy summary out).
// getActivityData does the fetching (the activity, the duplicate check, optionally segments).
import { feelWord } from "./writes";
import {
  type FetchFn, type IntervalsEnv, getActivities, intervalsGetRoot, IntervalsError, localDate, shiftDate, todayFor, DEFAULT_TIMEZONE,
} from "./intervals";
import { DUPLICATE_FIELDS, canEditFeedback, findDuplicates, sourceOf } from "./duplicates";
import { sortNewestFirst } from "./snapshot";
import { type Streams, STREAMS, parseStreams, sliceByIndex, statsForSlice } from "./window";
import { type IntervalDetail, getIntervalDetail } from "./intervalstats";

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
  // Rider-logged fields. CONFIRMED live (2 Dec 2026): icu_rpe (1 to 10) and feel (1 = strong ... 5 = weak); description assumed.
  ["rpe", "icu_rpe"],
  ["feel", "feel"],
  ["notes", "description"],
];
// Distance in metres. ASSUMPTION: icu_distance (as the snapshot uses), else distance.
const DISTANCE_FIELDS = ["icu_distance", "distance"];
// Segments. CONFIRMED by a live call (1 Dec 2026): GET /activity/{id}/segments returns a plain array like
//   {"id": 3562190602850755600, "start_index": 461, "end_index": 2367, "name": "Loopin Lava", "segment_id": 38132886, "starred": false}
// There is NO time, power or HR on an effort. start_index / end_index are positions in the activity's streams
// (1 Hz Zwift data). Issue #47: each segment's numbers now come from intervals.icu's own interval-stats
// (GET /activity/{id}/interval-stats?start_index&end_index, src/intervalstats.ts, one call per segment); the numbers
// worked out from the streams (one extra call) are the fallback. See getSegments for the request budget.
// NEW segment fields (names from the OpenAPI Interval schema, ASSUMPTIONS until seen live): wbal_start, wbal_end
// (W' balance in joules), max_watts, intensity (% of FTP), average_gradient (%), and stats_source
// ("interval-stats" or "streams (fallback)").
// Mapping stays tolerant: a wrapped list (efforts / segment_efforts) and a few alternative names are accepted.
export const SEGMENTS_PATH = (id: string | number) => `activity/${id}/segments`;
const EFFORT_LISTS = ["efforts", "segment_efforts"];
export const MAX_SEGMENTS = 20;       // keeps the answer (and the maths) small
export const MIN_DECOUPLING_SECS = 600; // decoupling is too noisy under 10 minutes

const first = (o: any, names: string[]) => names.map((n) => o?.[n]).find((v) => v !== undefined && v !== null);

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
  out.can_edit_feedback = canEditFeedback(raw); // false for Strava imports: set_activity_feedback would be refused
  const fw = feelWord(raw.feel); if (fw) out.feel_word = fw; // the same scale as the Intervals.icu screen (1 = strong)
  out.is_duplicate = dup.isDuplicate;
  out.duplicate_of = dup.isDuplicate ? dup.duplicateOf : undefined;
  out.is_race = isRaceName(raw?.name);
  return out;
}

// Map the segments response to [{name, segment_id, start_index, end_index}]. Throws if it is not a list.
export function mapSegments(data: any) {
  const list = Array.isArray(data) ? data : EFFORT_LISTS.map((k) => data?.[k]).find(Array.isArray);
  if (!Array.isArray(list)) throw new Error("unexpected segments response");
  return list.map((e: any) => ({
    name: first(e, ["name", "segment_name"]) ?? first(e?.segment, ["name"]),
    segment_id: first(e, ["segment_id"]) ?? first(e?.segment, ["id"]),
    start_index: first(e, ["start_index"]),
    end_index: first(e, ["end_index"]),
  }));
}

export interface SegmentSummary {
  name?: unknown; segment_id?: unknown;
  start_secs?: number; duration_secs?: number; distance_metres?: number;
  avg_watts?: number; normalised_power_w?: number; avg_hr?: number; max_hr?: number; decoupling_pct?: number;
  // Only when interval-stats answered:
  wbal_start?: number; wbal_end?: number; max_watts?: number; intensity?: number; average_gradient?: number;
  stats_source?: "interval-stats" | "streams (fallback)";
}
type MappedSegment = ReturnType<typeof mapSegments>[number];

// One segment's numbers worked out from the streams (the fallback). Pure (no fetching).
// Time comes from the streams: start = time[start_index], and the end sample (end_index) is INCLUDED.
// A segment whose indices do not fit the streams is listed by name only.
function segmentFromStreams(seg: MappedSegment, streams: Streams): SegmentSummary {
  const out: SegmentSummary = { name: seg.name, segment_id: seg.segment_id };
  const slice = sliceByIndex(streams, seg.start_index, seg.end_index);
  if (!slice) return out;
  const w = statsForSlice(streams, "seconds", slice, { decoupling: slice.endSecs - slice.startSecs >= MIN_DECOUPLING_SECS });
  return {
    ...out, start_secs: w.start_secs, duration_secs: w.duration_secs, distance_metres: w.distance_metres,
    avg_watts: w.avg_power_w, normalised_power_w: w.normalised_power_w, avg_hr: w.avg_hr, max_hr: w.max_hr,
    decoupling_pct: w.decoupling_pct,
  };
}

// Turn mapped segments + the activity's streams into the numbers. Pure (no fetching).
export function segmentStats(segments: ReturnType<typeof mapSegments>, streams: Streams): SegmentSummary[] {
  return segments.slice(0, MAX_SEGMENTS).map((seg) => segmentFromStreams(seg, streams));
}

// Put intervals.icu's own numbers over a segment (only where it has a value). `base` is the streams version if there
// is one (it keeps exact start, duration and distance). Without streams the start is start_index (1 Hz, CONFIRMED for
// Zwift) and the length is the index count (end included). Decoupling only for segments of 10 minutes or more.
export function segmentFromIntervalStats(seg: MappedSegment, d: IntervalDetail, base?: SegmentSummary): SegmentSummary {
  const out: SegmentSummary = { ...(base ?? { name: seg.name, segment_id: seg.segment_id }) };
  if (out.start_secs === undefined && Number.isInteger(seg.start_index) && Number.isInteger(seg.end_index) && seg.end_index >= seg.start_index) {
    out.start_secs = seg.start_index;
    out.duration_secs = seg.end_index - seg.start_index + 1;
  }
  if (out.distance_metres === undefined && d.distance_metres !== undefined) out.distance_metres = d.distance_metres;
  if (d.avg_power_w !== undefined) out.avg_watts = d.avg_power_w;
  if (d.normalised_power_w !== undefined) out.normalised_power_w = d.normalised_power_w;
  if (d.avg_hr !== undefined) out.avg_hr = d.avg_hr;
  if (d.max_hr !== undefined) out.max_hr = d.max_hr;
  if ((out.duration_secs ?? 0) < MIN_DECOUPLING_SECS) delete out.decoupling_pct;
  else if (d.decoupling_pct !== undefined) out.decoupling_pct = d.decoupling_pct;
  for (const k of ["wbal_start", "wbal_end", "max_watts", "intensity", "average_gradient"] as const) if (d[k] !== undefined) out[k] = d[k];
  out.stats_source = "interval-stats";
  return out;
}

// Duplicate flag for `target`, from nearby activities (the target itself is always in the list).
function duplicateInfo(target: any, nearby: any[]): DuplicateInfo {
  const others = nearby.filter((a) => a && String(a.id) !== String(target.id));
  const flag = findDuplicates([...others, target]).find((f) => String(f.id) === String(target.id));
  return flag ? { isDuplicate: true, duplicateOf: flag.duplicate_of } : { isDuplicate: false };
}

// Fetch one activity. id "latest" = newest non-duplicate in the last 14 days (one list call; whole records, because the
// newest one is then summarised from it).
// Any other id = GET the activity (ASSUMPTION: GET /activity/{id}) plus a +/-1 day list for the duplicate check (only the
// fields the duplicate rules read). With `withIntervals` the GET is `activity/{id}?intervals=true`, which brings the
// intervals in the same answer (returned as `intervals`, taken off the record) so no second request is needed.
// Returns undefined when there is no activity (latest only).
export async function getActivityData(
  env: IntervalsEnv, id: string, now: Date, fetchFn?: FetchFn, withIntervals = false,
): Promise<{ raw: any; dup: DuplicateInfo; intervals?: { icu_intervals: unknown; icu_groups: unknown } } | undefined> {
  if (id === "latest") {
    const today = todayFor(env, now);
    const list = await getActivities(env, shiftDate(today, -14), today, fetchFn);
    if (!Array.isArray(list)) throw new Error("Unexpected response from intervals.icu");
    const flagged = new Map(findDuplicates(list).map((f) => [String(f.id), f.duplicate_of]));
    const raw = sortNewestFirst(list.filter((a) => !flagged.has(String(a?.id))))[0];
    return raw && { raw, dup: duplicateInfo(raw, list) };
  }
  const path = `activity/${encodeURIComponent(id)}`;
  let raw: any;
  let intervals: { icu_intervals: unknown; icu_groups: unknown } | undefined;
  if (withIntervals) {
    // Combined GET. If it fails (other than 404 = no such activity) or has no icu_intervals list, the plain GET and the
    // separate /intervals call (getIntervals) are used instead, as before.
    try { raw = await intervalsGetRoot(env, `${path}?intervals=true`, fetchFn); }
    catch (err) { if (err instanceof IntervalsError && err.status === 404) throw err; raw = undefined; }
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.icu_intervals)) intervals = { icu_intervals: raw.icu_intervals, icu_groups: raw.icu_groups };
      delete raw.icu_intervals;
      delete raw.icu_groups;
    }
  }
  if (raw === undefined) raw = await intervalsGetRoot(env, path, fetchFn);
  const day = typeof raw?.start_date_local === "string" ? raw.start_date_local.slice(0, 10) : localDate(now, env.TIMEZONE || DEFAULT_TIMEZONE);
  const nearby = await getActivities(env, shiftDate(day, -1), shiftDate(day, 1), fetchFn, DUPLICATE_FIELDS);
  return { raw, dup: duplicateInfo(raw, Array.isArray(nearby) ? nearby : []), ...(intervals ? { intervals } : {}) };
}

// Segments, only if the record says it has segments. REQUEST BUDGET (free plan: 50 per call; get_activity itself
// uses at most about 13 for the activity, duplicate check, intervals and best efforts):
//   1 segments call + 1 streams call (always, run beside the first stats call: exact times and the fallback)
//   + at most MAX_STATS_CALLS interval-stats calls (one per segment) = at most 17 here.
// The FIRST segment is asked alone: if interval-stats fails for it, the other calls are not made (a broken or
// unsupported endpoint costs 1 request, not 15). The rest run in parallel. Segments past MAX_STATS_CALLS, and any
// segment whose own call fails, get today's streams numbers (stats_source "streams (fallback)").
// Failures never throw:
//   segments call fails -> { segments_unavailable: true }
//   a segment with neither interval-stats nor streams numbers -> its name only; if that happened because the streams call
//   failed, { segment_stats_unavailable: true }
export const MAX_STATS_CALLS = 15;
export async function getSegments(env: IntervalsEnv, raw: any, fetchFn?: FetchFn) {
  if (raw?.has_segments !== true || raw?.id === undefined) return {};
  let mapped: ReturnType<typeof mapSegments>;
  try {
    mapped = mapSegments(await intervalsGetRoot(env, SEGMENTS_PATH(raw.id), fetchFn));
  } catch {
    return { segments_unavailable: true };
  }
  const extra = mapped.length > MAX_SEGMENTS ? { segments_total: mapped.length } : {}; // said when the list was cut
  if (!mapped.length) return { segments: [] };
  const segs = mapped.slice(0, MAX_SEGMENTS);

  const streamsP: Promise<Streams | undefined> = intervalsGetRoot(env, STREAMS.path(String(raw.id)), fetchFn).then(parseStreams, () => undefined);
  const askable = segs.flatMap((s, i) => (Number.isInteger(s.start_index) && Number.isInteger(s.end_index) && s.end_index >= s.start_index ? [i] : [])).slice(0, MAX_STATS_CALLS);
  const details = new Map<number, IntervalDetail>();
  const ask = async (i: number) => {
    try { details.set(i, await getIntervalDetail(env, raw.id, segs[i].start_index, segs[i].end_index, fetchFn)); return true; } catch { return false; }
  };
  if (askable.length && await ask(askable[0])) await Promise.all(askable.slice(1).map(ask));
  const streams = await streamsP;

  let missing = false; // a segment ended up with no numbers because the streams were unavailable
  const out = segs.map((seg, i) => {
    const d = details.get(i);
    const fromStreams = streams ? segmentFromStreams(seg, streams) : undefined;
    if (d) return segmentFromIntervalStats(seg, d, fromStreams?.start_secs !== undefined ? fromStreams : undefined);
    if (fromStreams) return fromStreams.start_secs !== undefined ? { ...fromStreams, stats_source: "streams (fallback)" as const } : fromStreams;
    missing = true;
    return { name: seg.name, segment_id: seg.segment_id };
  });
  return { segments: out, ...(missing ? { segment_stats_unavailable: true } : {}), ...extra };
}

// ---------------------------------------------------------------------------------------------
// Full interval detail (issue #48): get_activity with include_intervals = true.
// ONE read-only GET: /api/v1/activity/{id}?intervals=true (or /api/v1/activity/{id}/intervals for "latest"), which gives { icu_intervals: [...], icu_groups: [...] }.
// Nothing is stored anywhere (no KV, no cache).
//
// FIELD TABLE. Names come from the intervals.icu OpenAPI file (docs/intervals-openapi.json, Interval and
// IntervalGroup). NOT yet confirmed against a real record, so all of them are ASSUMPTIONS until the coach has
// seen a live structured session. Units below are the ASSUMED ones (the file does not state them):
//   label, type (WORK or RECOVERY), start_time / end_time (seconds from the ride start), moving_time (secs),
//   average_watts, weighted_average_watts (normalised power), intensity (% of FTP, like icu_intensity),
//   average_heartrate / max_heartrate (bpm), average_cadence (rpm), decoupling (%),
//   wbal_start / wbal_end (W' balance in joules), zone (power zone number).
// A field the record lacks is simply left out.
// ---------------------------------------------------------------------------------------------
export const INTERVALS_PATH = (id: string | number) => `activity/${encodeURIComponent(String(id))}/intervals`;
export const MAX_INTERVALS = 40;           // keeps the answer small (a 20x30s session fits)
const INTERVAL_FIELDS = [
  "label", "type", "start_time", "end_time", "moving_time", "elapsed_time", "distance",
  "average_watts", "max_watts", "weighted_average_watts", "intensity",
  "average_heartrate", "max_heartrate", "average_cadence", "decoupling",
  "wbal_start", "wbal_end", "zone", "training_load", "joules_above_ftp",
] as const;
// Groups are runs of identical intervals (e.g. "2x 7m16s"); `count` says how many.
const GROUP_FIELDS = ["id", "count", ...INTERVAL_FIELDS.filter((f) => f !== "label" && f !== "type" && f !== "start_time" && f !== "end_time")] as const;

const pick = (o: any, names: readonly string[]) => {
  const out: Record<string, unknown> = {};
  for (const n of names) if (o?.[n] !== undefined && o?.[n] !== null) out[n] = o[n];
  return out;
};

// Pure mapper: raw IntervalsDTO in, tidy { intervals, interval_groups } out. Throws if the answer is not an object.
// Only WORK intervals are kept (recoveries are dropped); an interval with no `type` is kept to be safe.
export function mapIntervals(data: any) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("unexpected intervals response");
  const all = Array.isArray(data.icu_intervals) ? data.icu_intervals : [];
  const work = all.filter((i: any) => i && String(i.type ?? "WORK").toUpperCase() !== "RECOVERY");
  const out: Record<string, unknown> = { intervals: work.slice(0, MAX_INTERVALS).map((i: any) => pick(i, INTERVAL_FIELDS)) };
  if (work.length > MAX_INTERVALS) out.intervals_total = work.length; // said when the list was cut
  if (Array.isArray(data.icu_groups) && data.icu_groups.length) {
    out.interval_groups = data.icu_groups.map((g: any) => pick(g, GROUP_FIELDS));
  }
  return out;
}

// Fetch + map. Never throws: any failure (HTTP error, odd answer) gives
// { intervals_unavailable: true } so the rest of get_activity still works.
// `inline` = intervals already fetched with the activity (getActivityData withIntervals): no request is made.
export async function getIntervals(
  env: IntervalsEnv, raw: any, fetchFn?: FetchFn, inline?: { icu_intervals: unknown; icu_groups: unknown },
): Promise<Record<string, unknown>> {
  if (raw?.id === undefined || raw?.id === null) return { intervals_unavailable: true };
  try {
    return mapIntervals(inline ?? await intervalsGetRoot(env, INTERVALS_PATH(raw.id), fetchFn));
  } catch {
    return { intervals_unavailable: true };
  }
}
