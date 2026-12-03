// The get_power_curve tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_DURATIONS, DEFAULT_WINDOWS, MAX_DURATIONS, MAX_DURATION_SECS, MAX_WINDOWS, MAX_WINDOW_DAYS, getPowerCurve } from "../powercurve";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, withErrors } from "./shared";

export const powerCurveInput = {
  windows: z.array(z.number().int().min(1).max(MAX_WINDOW_DAYS)).max(MAX_WINDOWS).optional()
    .describe(`Windows in days, each ending today (default ${DEFAULT_WINDOWS.join(", ")}; max ${MAX_WINDOW_DAYS} days)`),
  durations: z.array(z.number().int().min(1).max(MAX_DURATION_SECS)).max(MAX_DURATIONS).optional()
    .describe(`Effort lengths in seconds (default ${DEFAULT_DURATIONS.join(", ")} = 5 s, 1, 3, 5, 10, 20, 60 min)`),
};
export const powerCurveOutput = {
  as_of: AS_OF,
  windows: z.array(z.object({
    days: z.number(), from: z.string().describe("YYYY-MM-DD, local"), to: z.string().describe("YYYY-MM-DD, local"),
    bests: z.array(z.object({
      secs: z.number().describe("Effort length in seconds"), watts: z.number(),
      date: z.string().describe("Local date the best was set, YYYY-MM-DD"), activity_id: z.string(),
    })).optional().describe("Best per duration; a duration with no data is left out"),
  })),
  durations_secs: z.array(z.number()),
  source: z.string().describe("Which data path was used"),
  rides_considered: z.number().describe("Non-duplicate rides with power in the longest window"),
  excluded_efforts: z.number().optional().describe("Bests set by an activity that is a duplicate or has no power, left out"),
  attempts: z.array(z.object({ query: z.string(), status: z.union([z.number(), z.string()]) })).optional()
    .describe("Every power-curves request made (query string and HTTP status, 200 = worked); for diagnosing"),
};

// What the client reads about this tool, with dates in the athlete's timezone.
export const powerCurveDescription = (tz: string) =>
  `Best power (watts) for each window in days (default ${DEFAULT_WINDOWS.join(" and ")}, each ending today, ${tz} dates) at each duration ` +
  `(default 5 s, 1, 3, 5, 10, 20 and 60 min), with the local date and activity id where each best was set. Use get_activity with that id for detail. ` +
  "INDOOR ONLY by rule: only non-duplicate rides with real power count (a watts stream or device_watts true), because the athlete has no outdoor power meter; " +
  "type and trainer are never used. A duration with no data is left out of bests. `source` says which data path was used; excluded_efforts counts bests set by a duplicate or a ride without power. " +
  GLOSSARY_POINTER;

async function powerCurveRun(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  return ok(env, now, await getPowerCurve(env, args, now, fetchFn));
}
export const powerCurveTool = withErrors(powerCurveRun);
