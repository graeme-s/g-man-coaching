// The get_trends tool: its input and output schemas, description and handler.
import { z } from "zod";
import { DEFAULT_TREND_DAYS, MAX_TREND_DAYS, METRICS, getTrends } from "../trends";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { AS_OF, formZoneSchema, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

const point = z.object({ date: z.string(), value: z.number().optional() });
const metricTrend = z.object({
  series: z.array(point).describe("Daily values, oldest first; a day with no data has no `value`"),
  rolling7: z.array(point).optional().describe("7-day rolling average (only weight, hrv, restingHR, sleepSecs, steps; for steps today's point is null because today is excluded)"),
  current: z.number().optional().describe("Latest value; omitted if no data"),
  avg7: z.number().optional().describe("Latest 7-day average"),
  change7d: z.number().optional().describe("Change over 7 days, same unit as the metric"),
  change28d: z.number().optional().describe("Change over 28 days, same unit as the metric. Noisy metrics: mean of available days now minus mean of available days around 28 days ago (see change28d_basis)"),
  change28d_basis: z
    .object({
      now_from: z.string().describe("YYYY-MM-DD, first day of the 'now' window"),
      now_to: z.string().describe("YYYY-MM-DD, last day of the 'now' window"),
      now_n: z.number().describe("Number of daily values averaged for 'now'"),
      then_from: z.string().describe("YYYY-MM-DD, first day of the 'then' window"),
      then_to: z.string().describe("YYYY-MM-DD, last day of the 'then' window"),
      then_n: z.number().describe("Number of daily values averaged for 'then'"),
    })
    .optional()
    .describe("Noisy metrics only: the days behind change28d"),
  low_data: z.boolean().optional().describe("true when 'now' or 'then' of change28d rests on fewer than 3 values: treat as indicative only"),
  direction: z.enum(["up", "down", "flat"]).optional().describe("28-day direction; flat = within the metric's threshold; omitted if not enough data"),
  source: z.string().optional().describe("eftp only: where the values came from; activities.icu_rolling_ftp normally, or a FALLBACK note"),
  zone: formZoneSchema.optional().describe("form and form_pct only: band of the latest day, read as % of CTL or absolute points per FORM_BAND_MODE"),
});

export const trendsInput = {
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_TREND_DAYS)
    .optional()
    .describe(`How many days back to look (default ${DEFAULT_TREND_DAYS}, max ${MAX_TREND_DAYS})`),
  metrics: z.array(z.enum(METRICS)).optional().describe("Which metrics to return (default: all)"),
};

export const trendsOutput = {
  as_of: AS_OF,
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  metrics: z.record(z.string(), metricTrend).describe("One entry per requested metric"),
};

// What the client reads about this tool.
export const trendsDescription = () =>
  `Direction of travel over the last N days (default ${DEFAULT_TREND_DAYS}, max ${MAX_TREND_DAYS}) for the chosen metrics (default: all). ` +
  "Metrics: weight (kg), hrv (ms), restingHR (bpm), sleepSecs (seconds), eftp (W, estimated FTP), " +
  "ctl (fitness), atl (fatigue), ramp (rampRate: CTL points per week), steps (per day), z2_efficiency (aerobic efficiency, W per bpm), form (CTL - ATL in points, so negative = tired, positive = fresh), form_pct ((CTL - ATL) / CTL * 100; form as a percentage of fitness). " +
  "form and form_pct also carry zone for the latest day (transition, fresh, grey, optimal, high_risk), read as percent of CTL or points per the worker's FORM_BAND_MODE (default percent). " +
  "weight, hrv, restingHR, sleepSecs and steps are noisy, so they also include rolling7 (a 7-day rolling average; needs at least 4 days of data) next to the raw daily series. " +
  "ctl and atl are already smoothed by intervals.icu (42-day and 7-day weighting), so they are raw daily values with no extra smoothing. " +
  "eftp is a step series: it only changes occasionally, so days without a new value repeat the last known one. " +
  "eftp comes from the activities' icu_rolling_ftp (latest non-duplicate Ride or VirtualRide of each day); `source` says so, or flags the wellness sportInfo fallback. " +
  "z2_efficiency is each indoor ride's Z2 power:HR (icu_power_hr_z2, watts per heart-beat: HIGHER = fitter aerobically). Only non-duplicate rides with real power (a watts stream; type and trainer are never used) and at least 20 minutes in Z2 count, so a short ride is left out (a day with two qualifying rides is averaged). It has no rolling7: avg7 is the mean of the qualifying rides in the last 7 days (null if none), and change7d / change28d use the same available-days method as the noisy metrics (change28d_basis and low_data apply, and with few rides low_data will often be true). direction up = more efficient; flat band is 0.03 W/bpm. " +
  "A day with no data has no value (never 0). " +
  "Per metric: current (latest value), avg7 (latest 7-day average), change7d and change28d (current vs 7 / 28 days earlier; ctl, atl, form, form_pct, ramp and eftp compare the exact days), " +
  "and direction: up, down or flat, based on change28d. flat means the change is inside a small per-metric threshold " +
  "(weight 0.5 kg, hrv 3 ms, restingHR 2 bpm, sleepSecs 20 minutes, eftp 2%, ctl 3, atl 5, form 5 points, form_pct 5 percentage points, ramp 1 CTL point/week, steps 1,000/day on the 7-day average, z2_efficiency 0.03 W/bpm), so it is not a real trend. " +
  "For the noisy metrics (weight, hrv, restingHR, sleepSecs, steps, and z2_efficiency) change7d and change28d are the difference between averages of the available days around each point, not single days: " +
  "now = mean of the days with data in the last 7 days (last 14 if none); then = mean of the days with data in a 7-day window centred 28 days ago (widened to +-7 days, then up to 42 days back if empty; for change7d a window of 4 to 6 days just before the last 7 days). " +
  "change28d_basis gives the dates and the number of values behind each side (now_from, now_to, now_n, then_from, then_to, then_n); low_data: true means either side has fewer than 3 values, so say the change is only indicative. " +
  "If either side has no data within those limits, the change and direction are omitted. avg7 and rolling7 are unchanged (need 4 of 7 days). " +
  "steps EXCLUDES TODAY from rolling7, avg7, change7d and change28d, because today's count is still partial; today's raw value stays in `series` (and `current`). " +
  "direction is omitted when there is not enough data. Empty fields are left out of all tool output. " + GLOSSARY_POINTER;

export async function trendsTool(
  env: IntervalsEnv,
  args: { days?: number; metrics?: string[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getTrends(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
