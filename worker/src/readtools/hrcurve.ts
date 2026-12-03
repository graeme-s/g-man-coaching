// The get_hr_curve tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_DURATIONS as HR_DEFAULT_DURATIONS, DEFAULT_WINDOWS as HR_DEFAULT_WINDOWS, HR_TYPES, MAX_DURATIONS as HR_MAX_DURATIONS, MAX_DURATION_SECS as HR_MAX_DURATION_SECS, MAX_WINDOWS as HR_MAX_WINDOWS, MAX_WINDOW_DAYS as HR_MAX_WINDOW_DAYS, getHrCurve } from "../hrcurve";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

export const hrCurveInput = {
  windows: z.array(z.number().int().min(1).max(HR_MAX_WINDOW_DAYS)).max(HR_MAX_WINDOWS).optional()
    .describe(`Windows in days, each ending today (default ${HR_DEFAULT_WINDOWS.join(", ")}; max ${HR_MAX_WINDOW_DAYS} days)`),
  durations: z.array(z.number().int().min(1).max(HR_MAX_DURATION_SECS)).max(HR_MAX_DURATIONS).optional()
    .describe(`Effort lengths in seconds (default ${HR_DEFAULT_DURATIONS.join(", ")} = 5, 20, 60 min)`),
  type: z.enum(HR_TYPES).optional().describe("Sport type (default VirtualRide; also Ride or Run)"),
};
export const hrCurveOutput = {
  as_of: AS_OF,
  type: z.string().describe("The sport type asked for"),
  windows: z.array(z.object({
    days: z.number(), from: z.string().describe("YYYY-MM-DD, local"), to: z.string().describe("YYYY-MM-DD, local"),
    bests: z.array(z.object({
      secs: z.number().describe("Effort length in seconds"), bpm: z.number().describe("Best sustained average heart rate, bpm"),
      date: z.string().optional().describe("Local date the best was set, YYYY-MM-DD (left out if intervals.icu did not say)"),
      activity_id: z.string().optional(),
    })).describe("Best per duration; a duration with no data is left out"),
  })).optional().describe("Omitted when hr_curve_unavailable"),
  durations_secs: z.array(z.number()),
  attempts: z.array(z.object({ query: z.string(), status: z.union([z.number(), z.string()]) })).optional()
    .describe("Only when the request failed: each hr-curves request and its HTTP status, for diagnosing"),
  hr_curve_unavailable: z.boolean().optional().describe("true = intervals.icu could not be read; say so, do not guess"),
};

// What the client reads about this tool.
export const hrCurveDescription = () =>
  `Best SUSTAINED HEART RATE (bpm) for each window in days (default ${HR_DEFAULT_WINDOWS.join(" and ")}, each ending today) at each duration (default 5, 20 and 60 min), ` +
  "with the local date and activity id of each best, for sport type VirtualRide (default), Ride or Run. " +
  "Use it to check a threshold-HR (LTHR) change intervals.icu made automatically (e.g. 161 to 163) against history: compare it with the best 20-minute HR. " +
  "ROUGH GUIDE ONLY, not a rule: best 20-minute HR x about 0.95 is near LTHR (a hard solo effort is needed for it to mean anything). " +
  "A duration with no data is left out of bests. `hr_curve_unavailable: true` means intervals.icu could not be read: say so rather than guessing. " +
  "Read-only, one request. For power use get_power_curve. " + GLOSSARY_POINTER;

export async function hrCurveTool(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[]; type?: string },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getHrCurve(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
