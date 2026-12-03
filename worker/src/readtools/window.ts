// The get_activity_window tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { getActivityWindow } from "../window";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

export const windowInput = {
  id: z.string().describe("Activity id (get_activity with \"latest\" or list_activities gives it)"),
  start: z.number().min(0).optional().describe("Window start: seconds from the start of the ride, or metres if unit is \"metres\" (default 0)"),
  end: z.number().min(0).optional().describe("Window end, same unit as start (default: the end of the ride)"),
  unit: z.enum(["seconds", "metres"]).optional().describe("What start and end mean (default seconds)"),
};
const windowNum = (d: string) => z.number().optional().describe(d);
export const windowOutput = {
  as_of: AS_OF,
  id: z.string(),
  unit: z.enum(["seconds", "metres"]),
  start_secs: windowNum("Window start, seconds from the start of the ride"),
  end_secs: windowNum("Window end, seconds from the start of the ride"),
  duration_secs: windowNum("Length of the window in seconds"),
  start_metres: windowNum("Distance at the window start (needs a distance stream)"),
  end_metres: windowNum("Distance at the window end"),
  distance_metres: windowNum("Distance covered in the window"),
  ride_duration_secs: windowNum("Length of the whole ride in seconds"),
  ride_distance_metres: windowNum("Length of the whole ride in metres"),
  avg_power_w: windowNum("Average power (W); omitted without a power stream"),
  normalised_power_w: windowNum("Normalised power (W): 30 s rolling average, 4th-power mean, 4th root"),
  avg_hr: windowNum("Average heart rate (bpm)"),
  max_hr: windowNum("Highest heart rate (bpm)"),
  power_hr: windowNum("Power:HR = average power / average HR (W per bpm)"),
  first_half_power_hr: windowNum("Power:HR of the first half of the window"),
  second_half_power_hr: windowNum("Power:HR of the second half of the window"),
  decoupling_pct: windowNum("(first half - second half) / first half x 100 of Power:HR; positive = drift (HR rising for the same power)"),
  source: z.string().optional().describe("Where the numbers came from: \"interval-stats\" (intervals.icu's own) or \"streams (fallback)\" (worked out here, the extra fields below are then missing)"),
  max_watts: windowNum("Highest power (W) in the window (interval-stats only)"),
  average_watts_kg: windowNum("Average power per kg (interval-stats only)"),
  intensity: windowNum("Intensity of the window as a percentage of FTP, 82.5 = 0.825 (interval-stats only)"),
  training_load: windowNum("Training load of the window (interval-stats only)"),
  joules: windowNum("Work done in the window (J, interval-stats only)"),
  joules_above_ftp: windowNum("Work above FTP in the window (J, interval-stats only)"),
  min_heartrate: windowNum("Lowest heart rate (bpm, interval-stats only)"),
  wbal_start: windowNum("W' balance at the start of the window (J, interval-stats only)"),
  wbal_end: windowNum("W' balance at the end of the window (J, interval-stats only)"),
  average_cadence: windowNum("Average cadence (rpm, interval-stats only)"),
  zone: windowNum("Power zone of the window (number, interval-stats only)"),
  average_gradient: windowNum("Average gradient (%, interval-stats only)"),
  total_elevation_gain: windowNum("Climbing in the window (m, interval-stats only)"),
};

// What the client reads about this tool.
export const windowDescription = () =>
  "Stats for PART of one ride, picked by id. start and end are seconds from the start of the ride (unit \"seconds\", the default) or metres from the start (unit \"metres\"); " +
  "end is optional and defaults to the end of the ride. Returns duration, average and normalised power (30 s rolling average, 4th power), average and max HR, " +
  "power_hr (average power / average HR) and decoupling_pct for that window only. " +
  "Decoupling compares Power:HR of the first half of the window with the second half: (first - second) / first x 100. Positive = drift (HR rose for the same power, i.e. fatigue or heat); about 0 or negative = steady. " +
  "Use it to (1) read decoupling WITHOUT a post-race cooldown or warm-up: set end (or start) to clip it out, and (2) split out a climb or a hard section for a race debrief, by seconds or by a distance range. " +
  "The numbers come from intervals.icu's own interval-stats (`source: \"interval-stats\"`), which also adds max_watts, average_watts_kg, intensity (% of FTP), training_load, joules, joules_above_ftp, min_heartrate, wbal_start / wbal_end (W' balance in joules at the start and end: use them to see how much of W' a climb or an effort used), average_cadence, zone, average_gradient and total_elevation_gain. " +
  "If interval-stats cannot be read the numbers are worked out from the ride's second-by-second data instead (`source: \"streams (fallback)\"`) and those extra fields are missing. " +
  "Power fields are left out if the ride has no power; a window in metres needs a distance stream. " +
  "Errors: window outside the ride, end not after start, or shorter than 60 s. " + GLOSSARY_POINTER;

export async function windowTool(
  env: IntervalsEnv,
  args: { id: string; start?: number; end?: number; unit?: "seconds" | "metres" },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getActivityWindow(env, args, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
