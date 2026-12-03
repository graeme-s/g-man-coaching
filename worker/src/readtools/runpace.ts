// The get_run_pace tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_DAYS_FOR_5K, DEFAULT_WINDOWS as PACE_DEFAULT_WINDOWS, MAX_DAYS_FOR_5K, MAX_WINDOWS as PACE_MAX_WINDOWS, MAX_WINDOW_DAYS as PACE_MAX_WINDOW_DAYS, getRunPace } from "../pace";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

export const runPaceInput = {
  windows: z.array(z.number().int().min(1).max(PACE_MAX_WINDOW_DAYS)).max(PACE_MAX_WINDOWS).optional()
    .describe(`Windows in days, each ending today (default ${PACE_DEFAULT_WINDOWS.join(", ")}; max ${PACE_MAX_WINDOW_DAYS} days)`),
  days_for_5k: z.number().int().min(1).max(MAX_DAYS_FOR_5K).optional()
    .describe(`How many days back to look for best 5 km efforts (default ${DEFAULT_DAYS_FOR_5K}, max ${MAX_DAYS_FOR_5K})`),
};
export const runPaceOutput = {
  as_of: AS_OF,
  type: z.string().describe("Always Run"),
  windows: z.array(z.object({
    days: z.number(), from: z.string().describe("YYYY-MM-DD, local"), to: z.string().describe("YYYY-MM-DD, local"),
    bests: z.array(z.object({
      distance_m: z.number(), label: z.string().describe("1 km, 5 km or 10 km"),
      time_secs: z.number(), time: z.string().describe("Best time, m:ss (or h:mm:ss)"),
      pace: z.string().describe("Pace of that best, min/km as m:ss"), pace_secs_per_km: z.number(),
      date: z.string().optional().describe("Local date, YYYY-MM-DD (left out if intervals.icu did not say)"),
      activity_id: z.string().optional(),
    })).optional().describe("A distance with no data is left out; omitted when there are no runs in the window (see note)"),
    note: z.string().optional().describe("'no runs in this window' when bests is omitted"),
  })).optional().describe("Omitted when pace_curve_unavailable"),
  efforts_5k: z.array(z.object({
    date: z.string().optional(), activity_id: z.string().optional(),
    time_secs: z.number(), time: z.string().describe("Best 5 km time inside that run, m:ss"),
    pace: z.string().describe("min/km as m:ss"), pace_secs_per_km: z.number(),
  })).optional().describe("Best 5 km per run, newest first, up to 10 (parkrun progress). Omitted when efforts_5k_unavailable"),
  efforts_5k_note: z.string().optional().describe("Set when efforts_5k is empty: no 5 km runs in the period"),
  threshold_pace: z.object({
    raw: z.number().describe("The number stored in intervals.icu (assumed metres per second)"),
    pace_units: z.string().optional().describe("The unit intervals.icu displays, e.g. MINS_KM"),
    pace: z.string().optional().describe("Threshold pace as min/km m:ss; left out when the unit is unclear"),
    pace_secs_per_km: z.number().optional(), note: z.string(),
  }).optional().describe("From the Run sport settings; omitted if none is set"),
  attempts: z.array(z.object({ query: z.string(), status: z.union([z.number(), z.string()]) })).optional()
    .describe("Only when a request failed: each request and its HTTP status, for diagnosing"),
  pace_curve_unavailable: z.boolean().optional().describe("true = the pace curve could not be read; say so, do not guess"),
  efforts_5k_unavailable: z.boolean().optional().describe("true = best 5 km efforts could not be read; say so, do not guess"),
  threshold_pace_unavailable: z.boolean().optional().describe("true = sport settings could not be read, so threshold pace is unknown"),
};

// What the client reads about this tool.
export const runPaceDescription = () =>
  `RUNNING pace, read-only. Use it for running and parkrun (5 km) progress and for race-pace guidance from threshold pace. Returns: (1) the best time and pace (min/km, m:ss) for 1 km, 5 km and 10 km in each window in days (default ${PACE_DEFAULT_WINDOWS.join(" and ")}, each ending today), with the date and activity id; a distance with no data is left out; ` +
  `(2) efforts_5k: the best 5 km inside each run, newest first, up to 10, over the last days_for_5k days (default ${DEFAULT_DAYS_FOR_5K}, max ${MAX_DAYS_FOR_5K}); (3) threshold_pace from the Run sport settings, as min/km (pace_units is the unit intervals.icu displays). ` +
  "The athlete only runs occasionally, so empty results are normal: a window with no runs has no bests and note 'no runs in this window'; empty efforts_5k has efforts_5k_note. Say so plainly, do not invent times. " +
  "pace_curve_unavailable / efforts_5k_unavailable / threshold_pace_unavailable mean that part could not be read: say so rather than guessing, the other parts still stand. Race pace guidance is a rough guide from threshold pace and recent bests, not a rule. " +
  "Read-only. For cycling use get_power_curve. " + GLOSSARY_POINTER;

export async function runPaceTool(
  env: IntervalsEnv,
  args: { windows?: number[]; days_for_5k?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getRunPace(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
