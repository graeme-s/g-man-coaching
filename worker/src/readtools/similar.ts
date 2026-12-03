// The find_similar_efforts tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_LIMIT as SIM_DEFAULT_LIMIT, DEFAULT_MAX_MINUTES, DEFAULT_MAX_PCT_FTP, DEFAULT_MIN_MINUTES, DEFAULT_MIN_PCT_FTP, MAX_LIMIT as SIM_MAX_LIMIT, DEFAULT_TYPE as SIM_DEFAULT_TYPE, DEFAULT_DETAIL_LIMIT as SIM_DEFAULT_DETAIL, MAX_DETAIL_LIMIT as SIM_MAX_DETAIL, MAX_MINUTES, MAX_PCT_FTP, MIN_MINUTES as SIM_MIN_MINUTES, MIN_PCT_FTP, SEARCH_TYPES, findSimilarEfforts } from "../intervalsearch";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, withErrors } from "./shared";

export const similarEffortsInput = {
  min_minutes: z.number().min(SIM_MIN_MINUTES).max(MAX_MINUTES).optional().describe(`Shortest interval in minutes (default ${DEFAULT_MIN_MINUTES}; ${SIM_MIN_MINUTES} to ${MAX_MINUTES})`),
  max_minutes: z.number().min(SIM_MIN_MINUTES).max(MAX_MINUTES).optional().describe(`Longest interval in minutes (default ${DEFAULT_MAX_MINUTES}; must not be below min_minutes)`),
  min_pct_ftp: z.number().min(MIN_PCT_FTP).max(MAX_PCT_FTP).optional().describe(`Lowest intensity as % of FTP (default ${DEFAULT_MIN_PCT_FTP}; ${MIN_PCT_FTP} to ${MAX_PCT_FTP})`),
  max_pct_ftp: z.number().min(MIN_PCT_FTP).max(MAX_PCT_FTP).optional().describe(`Highest intensity as % of FTP (default ${DEFAULT_MAX_PCT_FTP}; must not be below min_pct_ftp)`),
  type: z.enum(SEARCH_TYPES).optional().describe(`What the intensity is measured in: AUTO, POWER, HR or PACE (default ${SIM_DEFAULT_TYPE})`),
  min_reps: z.number().int().min(1).optional().describe("Only activities with at least this many matching intervals"),
  max_reps: z.number().int().min(1).optional().describe("Only activities with at most this many matching intervals"),
  limit: z.number().int().min(1).max(SIM_MAX_LIMIT).optional().describe(`Most activities to return (default ${SIM_DEFAULT_LIMIT}, max ${SIM_MAX_LIMIT})`),
  detail_limit: z.number().int().min(0).max(SIM_MAX_DETAIL).optional().describe(`How many of the newest matches also get their best interval looked up (default ${SIM_DEFAULT_DETAIL}, max ${SIM_MAX_DETAIL}); each costs one request`),
};
export const similarEffortsOutput = {
  as_of: AS_OF,
  query: z.object({
    min_minutes: z.number(), max_minutes: z.number(), min_pct_ftp: z.number(), max_pct_ftp: z.number(),
    type: z.string().optional(), min_reps: z.number().optional(), max_reps: z.number().optional(), limit: z.number(), detail_limit: z.number().optional(),
  }).describe("The search actually made, defaults filled in"),
  efforts: z.array(z.object({
    id: z.string(), date: z.string().optional().describe("Local date, YYYY-MM-DD"), name: z.string().optional(), type: z.string().optional(),
    ftp: z.number().optional().describe("The FTP (watts) intervals.icu had on that day"),
    intervals: z.array(z.object({
      duration_secs: z.number().optional(), avg_watts: z.number().optional(), intensity_pct: z.number().optional(), avg_hr: z.number().optional(),
    })).optional().describe("The matching interval(s), only if the search answer itself carried them (it normally does not)"),
    best_interval: z.object({
      source: z.enum(["detected_interval", "best_effort"]).optional().describe("detected_interval = one of Intervals' own detected work intervals; best_effort = no detected interval was the searched length (e.g. a TTT split into short pulls), so this is the ride's best stretch of the target length from its power data"),
      outside_intensity_range: z.boolean().optional().describe("best_effort only: true = its % of FTP is outside min_pct_ftp..max_pct_ftp (it is not filtered out, just flagged)"),
      label: z.string().optional(), start_secs: z.number().optional().describe("Seconds from the start of the activity"), duration_secs: z.number(),
      avg_watts: z.number().optional(), intensity_pct: z.number().optional().describe("% of FTP"), avg_hr: z.number().optional(), np: z.number().optional().describe("Normalised power (W) of the interval or best effort, on both sources. For TTTs and races compare np rather than avg_watts: soft-pedalling between pulls drags the average down"),
    }).optional().describe("The best matching WORK interval of this activity: in range, highest average watts (else the longest in range); or, if no detected interval is the searched length, its best_effort"),
    best_interval_unavailable: z.boolean().optional().describe("true = this activity's intervals (or its best-effort fallback) could not be read; the row stands without them"),
    probable_duplicate_of: z.string().optional().describe("Id of the activity this row probably copies (HealthFit etc.); only checked among these rows"),
    duplicate_reason: z.string().optional(),
  })).optional().describe("One row per matching activity, newest first. Omitted when interval_search_unavailable"),
  note: z.string().optional().describe("Present when nothing matched"),
  suggestion: z.string().optional().describe("A concrete wider search to try when nothing matched"),
  detail_omitted: z.number().optional().describe("How many rows beyond detail_limit have no best_interval (summary only)"),
  intervals_not_returned: z.boolean().optional().describe("true = no row has any interval detail; gave activities without their intervals; use get_activity (include_intervals / best_efforts) on the one you want"),
  attempts: z.array(z.object({ query: z.string(), status: z.union([z.number(), z.string()]) })).optional().describe("Only when the request failed: the query and HTTP status, for diagnosing"),
  interval_search_unavailable: z.boolean().optional().describe("true = intervals.icu could not be searched; say so, do not guess"),
};

// What the client reads about this tool.
export const similarEffortsDescription = () =>
  `Find every activity with an interval of a given length and intensity, to compare like-for-like efforts over time (newest first). Defaults: interval type ${SIM_DEFAULT_TYPE}, ${DEFAULT_MIN_MINUTES} to ${DEFAULT_MAX_MINUTES} minutes (wide because intervals.icu often splits a 20-minute test into slightly shorter pieces) at ${DEFAULT_MIN_PCT_FTP} to ${DEFAULT_MAX_PCT_FTP}% of FTP, i.e. roughly 20-minute threshold efforts such as FTP tests and long climbs (The Grade, Spiral Summit). ` +
  `Inputs: min_minutes/max_minutes (${SIM_MIN_MINUTES} to ${MAX_MINUTES}), min_pct_ftp/max_pct_ftp (${MIN_PCT_FTP} to ${MAX_PCT_FTP}), optional type (AUTO, POWER, HR, PACE), min_reps/max_reps, limit (default ${SIM_DEFAULT_LIMIT}, max ${SIM_MAX_LIMIT}), detail_limit (default ${SIM_DEFAULT_DETAIL}, max ${SIM_MAX_DETAIL}). ` +
  "Each row in `efforts` is an activity: id, date, name, type, ftp (the FTP on that day) and `best_interval` = its best matching work interval (label, start_secs, duration_secs, avg_watts, intensity_pct as % of FTP, avg_hr, np): the highest average power in range, or the longest in range if none fits the intensity. `best_interval.source` says where it came from: detected_interval = one of Intervals' own detected work intervals; best_effort = no detected interval was the searched length (typical for a team time trial, which Intervals splits into short pulls), so it is the ride's best stretch of the target length (20 minutes if that is inside the searched range, else the midpoint) from the power data: duration_secs, start_secs, avg_watts, avg_hr, intensity_pct. A best_effort is NOT filtered by % FTP: `outside_intensity_range: true` flags one outside the asked range, so say so when comparing. A ride shorter than the target or without power gets no best_interval. Use it for like-for-like comparison of time, average power, % FTP and average HR across dates. " +
  "Only the newest detail_limit rows get a best_interval (all rows share one extra request; rows with no detected interval of the searched length cost up to 2 more each); `detail_omitted` says how many rows were left as summary, so call again with a narrower search or use get_activity (include_intervals) on one. `best_interval_unavailable: true` on a row means only that activity's intervals could not be read. " +
  "When nothing matches, `efforts` is empty with a `note` and a `suggestion` (a concrete wider search): widen the search (e.g. 12 to 35 minutes at 85 to 115% of FTP, or type AUTO) and try again rather than concluding there are no efforts. " +
  "`probable_duplicate_of` marks a row that probably copies another row (HealthFit etc.); it is only checked among the rows returned, so a copy may go unmarked. " +
  "`interval_search_unavailable: true` means intervals.icu could not be searched: say so rather than guessing. Read-only, at most 2 + 2 x detail_limit requests (32 at the maximum). " + GLOSSARY_POINTER;

async function similarEffortsRun(
  env: IntervalsEnv,
  args: Parameters<typeof findSimilarEfforts>[1],
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  return ok(env, now, await findSimilarEfforts(env, args, fetchFn));
}
export const similarEffortsTool = withErrors(similarEffortsRun);
