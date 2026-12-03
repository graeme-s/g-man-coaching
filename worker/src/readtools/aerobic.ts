// The get_aerobic_efficiency tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { BUCKET_WATTS, DEFAULT_WINDOW_DAYS, FLAT_BPM, MAX_WINDOW_DAYS as MAX_AEROBIC_DAYS, MIN_MINUTES, getAerobicEfficiency } from "../aerobic";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

export const aerobicInput = {
  window_days: z.number().int().min(1).max(MAX_AEROBIC_DAYS).optional()
    .describe(`Length of each window in days (default ${DEFAULT_WINDOW_DAYS}, max ${MAX_AEROBIC_DAYS}). The last N days are compared with the N days before them`),
};
const aerobicReading = z.object({ bpm: z.number().describe("Heart rate at this power, bpm"), minutes: z.number().describe("Minutes of data behind it") });
const aerobicRange = z.object({ from: z.string().describe("YYYY-MM-DD, local"), to: z.string().describe("YYYY-MM-DD, local") });
export const aerobicOutput = {
  as_of: AS_OF,
  window_days: z.number(),
  current_window: aerobicRange.describe("The last N days"),
  previous_window: aerobicRange.describe("The N days before that"),
  min_minutes: z.number().describe("A power bucket with less data than this is ignored"),
  buckets: z.array(z.object({
    watts: z.number().describe("Power bucket, W"),
    current: aerobicReading.optional().describe("Left out when the bucket has under min_minutes of data"),
    previous: aerobicReading.optional().describe("Left out when the bucket has under min_minutes of data"),
    change_bpm: z.number().optional().describe("current minus previous; negative = heart rate fell = fitter. Only when both windows have data"),
    direction: z.enum(["down", "up", "flat"]).optional().describe("down = heart rate fell (better), up = rose (worse), flat = within the band"),
  })).optional().describe("One entry per power bucket; omitted when aerobic_efficiency_unavailable"),
  aerobic_efficiency_unavailable: z.boolean().optional().describe("true = intervals.icu could not be read; say so, do not guess"),
};

// What the client reads about this tool, with dates in the athlete's timezone.
export const aerobicDescription = (tz: string) =>
  `Is the athlete's aerobic fitness improving? Compares HEART RATE at the same POWER over the last window_days days (default ${DEFAULT_WINDOW_DAYS}, max ${MAX_AEROBIC_DAYS}, ${tz} dates) with the window_days days before that, for the power buckets ${BUCKET_WATTS.join(", ")} W. ` +
  "A LOWER heart rate at the same power means fitter. Each bucket has `current` and `previous` ({bpm, minutes of data behind it}); a bucket with under " + MIN_MINUTES + " minutes in a window is ignored (that side is left out, so there is no change). " +
  `When both sides exist: change_bpm (current minus previous; negative = heart rate fell = better) and direction: down (better), up (worse) or flat (within ${FLAT_BPM} bpm, our own band, not a coach-agreed one: treat flat as noise). ` +
  "Quote the minutes so the athlete can judge how solid each figure is. Indoor rides only (Zwift: asked as sport type VirtualRide; only rides with a power stream can contribute). " +
  "Use it for 'is my Z2 getting easier?' questions; get_trends z2_efficiency gives the per-ride view. " +
  "`aerobic_efficiency_unavailable: true` means intervals.icu could not be read (no buckets): say so rather than guessing. Two requests. " + GLOSSARY_POINTER;

export async function aerobicTool(
  env: IntervalsEnv,
  args: { window_days?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getAerobicEfficiency(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
