// The get_activity tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { canEditFeedback } from "../duplicates";
import { toLocalTimestamp } from "../time";
import { getBestEfforts } from "../besteffort";
import { getActivityData, getIntervals, getSegments, summariseActivity } from "../activity";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, withErrors } from "./shared";

export const activityInput = {
  id: z.string().describe('intervals.icu activity id (e.g. "i12345678"), or "latest" for the newest non-duplicate activity in the last 14 days'),
  detail: z.enum(["summary", "full"]).optional().describe('"summary" (default) = key numbers; "full" = the raw intervals.icu record'),
  include_intervals: z.boolean().optional().describe("true = also return the full detail of each work interval and the interval groups (summary only; default false). Use for FTP tests and structured sessions"),
  include_segments: z.boolean().optional().describe("true = also return the activity's segments (Zwift/Strava segments such as KOMs and climbs) with their numbers (summary only; default false). Costs one request plus up to 16 more, so ask for it only when segments matter"),
  best_efforts: z.array(z.number()).max(5).optional().describe("Durations in seconds (up to 5, e.g. [60, 300, 1200]) = also return the best average power within this ride for each, with when it started and the HR and decoupling for that stretch (summary only; default off)"),
};

export const activityOutput = {
  as_of: AS_OF,
  detail: z.enum(["summary", "full"]),
  activity: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "summary: tidy key fields (see the tool description); full: the raw intervals.icu record with empty fields removed " +
      "and UTC timestamps converted to local time. Omitted if there is no activity (latest only)",
    ),
};

// Timestamps in a raw intervals.icu activity that are UTC and get converted to local time.
// CONFIRMED by the spec (Activity: start_date, icu_sync_date, analyzed, created); `updated` is NOT an Activity field in the spec, so it only matters
// if intervals.icu sends it anyway. start_date_local is already local so it is left alone. Unlisted fields pass through untouched.
const UTC_ACTIVITY_TIMESTAMPS = ["start_date", "icu_sync_date", "analyzed", "updated", "created"];

function localiseRawActivity(a: any, env: IntervalsEnv) {
  const out = { ...a };
  for (const f of UTC_ACTIVITY_TIMESTAMPS) if (f in out) out[f] = toLocalTimestamp(out[f], env.TIMEZONE);
  return out;
}

// What the client reads about this tool.
export const activityDescription = () =>
  'One activity in detail: id (or "latest" = newest non-duplicate activity of the last 14 days). detail "summary" (default) or "full" (the raw intervals.icu record). ' +
  "Summary fields: name, type, start_local, moving_time_secs, distance_metres, elevation_metres; avg_power_w, normalised_power_w, " +
  "intensity_factor_pct (IF as a PERCENTAGE, e.g. 82.5 = 0.825), variability_index, training_load, power_load, hr_load, eftp_w; avg_hr, max_hr, avg_cadence; " +
  "decoupling_pct, efficiency_factor / power_hr (power:HR), wbal_max_depletion_joules (W' max depletion), joules_above_ftp; " +
  "power_zone_times ([{zone: 1..7, secs}], indoor rides), sweet_spot_secs and sweet_spot_pct ({min, max} as % of FTP; the sweet spot overlaps the zones, so it is NOT a zone) and hr_zone_times_secs (Zone 1 first); interval_summary (detected intervals, e.g. \"2x 7m16s 251w\"); " +
  "ONLY when include_segments is true (it costs up to about 17 requests, so leave it off unless segments matter): segments (only when the activity has segments; up to 20, in ride order: [{name, segment_id, start_secs (from the ride start), duration_secs, distance_metres, avg_watts, normalised_power_w, avg_hr, max_hr, decoupling_pct (only for segments of 10 minutes or more), wbal_start and wbal_end (W' balance in joules at the start and end of the segment: how much of W' a KOM or climb used), max_watts, intensity (% of FTP), average_gradient (%), stats_source}], taken from intervals.icu's own interval-stats (stats_source \"interval-stats\"; the first 15 segments, one request each), or worked out from the ride's second-by-second data (stats_source \"streams (fallback)\", without the W' balance, max_watts, intensity and gradient fields); " +
  "segments_total says how many there were if the list was cut at 20; segment_stats_unavailable is true if neither source could be read for a segment, in which case only name and segment_id are given; segments_unavailable is true if the segment list itself could not be read); " +
  "ONLY when include_intervals is true (ask for it when analysing an FTP test, a ramp test or any structured / interval session, where interval_summary is too coarse; it adds no extra request for an activity id; \"latest\" costs one extra call): " +
  "intervals (work intervals only, in order, up to 40: [{label, type, start_time and end_time (seconds from the ride start), moving_time (secs), average_watts, max_watts, weighted_average_watts (normalised power), intensity (% of FTP), average_heartrate, max_heartrate, average_cadence, decoupling (%), wbal_start and wbal_end (W' balance in joules), zone, training_load, joules_above_ftp}]; missing fields are left out; intervals_total says how many there were if cut at 40) " +
  "and interval_groups (runs of identical intervals: [{id, count, and the same averages}]); intervals_unavailable is true if the interval data could not be read (the rest of the answer is still fine); " +
  "ONLY when best_efforts is given as seconds, e.g. [60, 300, 1200] (up to 5; one or two extra calls per duration, so leave it off otherwise): " +
  "best_efforts = [{secs, watts (best average power for that duration WITHIN this ride), start_secs (from the ride start), start_local, avg_hr, max_hr, decoupling (%, only for 10 minutes or longer)}], in ascending duration; " +
  "an entry may instead be {secs, too_short: true} (ride shorter than that), {secs, unavailable: true} (that search failed) or carry hr_unavailable: true (power found, HR could not be read); " +
  "best_efforts_unavailable is true if the best efforts could not be read at all (the rest of the answer is still fine). " +
  "FOR AN FTP TEST OR A RACE: ask best_efforts [1200] and use 95% of the 20-minute power as a guide to FTP; compare it with Intervals' own eFTP (eftp_w) and say which you trust and why. " +
  "source (ZWIFT, Garmin, HealthFit...), is_duplicate and duplicate_of (probable duplicate, e.g. a HealthFit copy); " +
  'is_race (the name contains "Race:" or "Zwift Racing League"); rpe (1 = very easy to 10 = maximal), feel (stored 1 = strong, 2 = good, 3 = normal, 4 = poor, 5 = weak; LOW is GOOD) with feel_word giving the word, and notes, when logged; can_edit_feedback (false for Strava-imported activities, which the API cannot update: do not try set_activity_feedback on those). Missing fields are left out. ' +
  GLOSSARY_POINTER;

async function activityRun(
  env: IntervalsEnv,
  args: { id: string; detail?: "summary" | "full"; include_intervals?: boolean; include_segments?: boolean; best_efforts?: number[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const detail = args.detail ?? "summary";
  const found = await getActivityData(env, args.id, now, fetchFn, detail === "summary" && !!args.include_intervals);
  if (!found) return ok(env, now, { detail });
  // Full: the raw record as it is (segment numbers are only worked out for the summary).
  if (detail === "full") return ok(env, now, { detail, activity: { ...localiseRawActivity(found.raw, env), can_edit_feedback: canEditFeedback(found.raw) } });
  const summary = summariseActivity(found.raw, found.dup);
  return ok(env, now, { detail, activity: {
    ...summary,
    ...(args.include_segments ? await getSegments(env, found.raw, fetchFn) : {}),
    ...(args.include_intervals ? await getIntervals(env, found.raw, fetchFn, found.intervals) : {}),
    ...(args.best_efforts?.length ? await getBestEfforts(env, found.raw, args.best_efforts, fetchFn) : {}),
  } });
}
export const activityTool = withErrors(activityRun);
