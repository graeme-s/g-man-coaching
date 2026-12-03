// The get_weekly_summary tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_TARGET, DEFAULT_WEEKS, MAX_WEEKS, getWeeklySummary } from "../weekly";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, withErrors } from "./shared";

export const weeklyInput = {
  weeks: z.number().int().min(1).max(MAX_WEEKS).optional().describe(`How many ISO weeks (Monday to Sunday), the current one included (default ${DEFAULT_WEEKS}, max ${MAX_WEEKS})`),
  target: z.number().min(0).optional().describe(`Sessions per week to count as a hit (default ${DEFAULT_TARGET})`),
};

const sportTotals = z.object({ hours: z.number(), distance_km: z.number(), load: z.number().describe("icu_training_load") });
const weekSchema = z.object({
  week_start: z.string().describe("Monday, YYYY-MM-DD"),
  in_progress: z.boolean().describe("true for the current week, which is not finished"),
  sessions: z.number().describe("Rides + runs + strength sessions of 15+ min; duplicates and walks excluded"),
  total_load: z.number().describe("icu_training_load summed over ALL non-duplicate activities in the week, walks included (they feed CTL/ATL), whole number; by_sport.load counts sessions only"),
  target: z.number(),
  hit: z.boolean().describe("sessions >= target"),
  counts_by_type: z.record(z.string(), z.number()).optional().describe("All non-duplicate activities by intervals.icu type, walks and short strength included; omitted for an empty week"),
  by_sport: z.object({ ride: sportTotals, run: sportTotals, strength: sportTotals }).describe("Counted sessions only"),
  strength_sessions: z.number().describe("Strength sessions of 15+ min"),
  time_in_zone: z.object({
    power_secs: z.array(z.number()).optional().describe("Seconds in power zones 1.. (indoor rides, i.e. rides with a power stream); omitted if none"),
    hr_secs: z.array(z.number()).optional().describe("Seconds in HR zones 1.. (outdoor rides and runs); omitted if none"),
  }).optional().describe("Omitted when the week has no zone time"),
});
export const weeklyOutput = {
  as_of: AS_OF,
  target: z.number(),
  current_streak: z.number().describe("Completed weeks in a row that hit the target, plus the in-progress week if it has already hit"),
  this_week: z.object({ sessions: z.number(), target: z.number(), remaining: z.number() }),
  weeks: z.array(weekSchema).describe("Oldest first; every week is present, with zeros when empty"),
  planned: z.object({
    week: z.string().describe("The current ISO week, e.g. 2026W49"),
    anchors_planned: z.number(), anchors_done: z.number(), bonus_planned: z.number(), bonus_done: z.number(),
    sessions: z.array(z.object({
      key: z.string().optional().describe("The session's `gman-<week>-<day>-<slug>` key (its external_id): use it with update_planned_session / remove_planned_session"),
      uid: z.string().optional().describe("Intervals' own opaque id; do not use it"),
      date: z.string(), day: z.string(), kind: z.enum(["anchor", "bonus"]), name: z.string().optional(), type: z.string().optional(),
      done: z.boolean().optional().describe("true = an activity of the same sport family happened that day; false = none yet; left out = cannot tell (no sport on the planned session)"),
      matched_activity: z.object({ id: z.union([z.string(), z.number()]).optional(), name: z.string().optional(), type: z.string().optional() }).optional(),
    })).optional().describe("Left out when nothing is planned"),
  }).optional().describe("Planned vs done for the CURRENT week, from the sessions this connector wrote to the calendar (external_id gman-<week>-..., tag g-man)"),
  anchors_planned: z.number().optional().describe("Same as planned.anchors_planned"),
  anchors_done: z.number().optional().describe("Same as planned.anchors_done"),
  planned_unavailable: z.boolean().optional().describe("true when the calendar could not be read: the rest of the summary is unaffected"),
};

// What the client reads about this tool, with dates in the athlete's timezone.
export const weeklyDescription = (tz: string) =>
  `Consistency per ISO week (Monday to Sunday, ${tz}) for the last N weeks (default ${DEFAULT_WEEKS}, max ${MAX_WEEKS}), oldest first; the current week is included with in_progress true. ` +
  `Optional target = sessions per week that count as a hit (default ${DEFAULT_TARGET}). ` +
  "SESSION COUNT RULES (report them this way): a session is a ride (Ride, VirtualRide, GravelRide etc.), a run (Run, VirtualRun, TrailRun; parkrun is a run) " +
  "or a strength session (type WeightTraining) of 15 minutes or more. Walks and hikes do NOT count, a strength session under 15 minutes does NOT count, and flagged duplicates (e.g. HealthFit copies) are left out of everything. " +
  "counts_by_type lists every non-duplicate activity by type, including the ones that do not count. " +
  "Per week: week_start, sessions, total_load (all non-duplicate activities, walks included), target, hit (sessions >= target), by_sport {ride, run, strength} each with hours, distance_km and load (icu_training_load; counted sessions only), strength_sessions, " +
  "and time_in_zone: power_secs (seconds in power zones 1.., indoor rides) and hr_secs (seconds in HR zones 1.., outdoor rides and runs). " +
  "Indoor or outdoor is decided from the recording's streams only: a ride with a power (watts) stream is indoor, because the athlete has no outdoor power meter (Zwift rides also carry a virtual latlng stream, so GPS can't be used); the type name and trainer flag are never used. " +
  "Empty weeks are present with zeros. current_streak = completed weeks in a row (most recent first) that hit the target; the in-progress week adds 1 only once it has hit, and a week still short of target does not break the streak. " +
  "this_week = {sessions, target, remaining}. The streak can only look back as far as the weeks requested, so ask for more weeks for a long streak. " +
  "PLANNED VS DONE (current week only): `planned` lists the sessions this connector wrote to the calendar with write_week_plan (external_id gman-<ISO week>-<day>-<slug>, tag g-man): per session key (that external_id; pass it to update_planned_session / remove_planned_session), uid (intervals.icu's own opaque id, ignore it), date, day, kind (anchor = WORKOUT, bonus = NOTE), name, type, done and matched_activity, plus anchors_planned, anchors_done, bonus_planned, bonus_done (also top-level anchors_planned and anchors_done). " +
  "done is true when an activity happened the SAME DAY in the SAME SPORT FAMILY (any ride type for Ride or VirtualRide, Run, WeightTraining of 15+ minutes); it does not judge whether the workout was followed. done left out = cannot tell (no sport on the planned session, e.g. a bonus note). " +
  "planned is empty when nothing is planned; planned_unavailable true means the calendar could not be read (the rest is unaffected). " + GLOSSARY_POINTER;

async function weeklyRun(
  env: IntervalsEnv,
  args: { weeks?: number; target?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  return ok(env, now, await getWeeklySummary(env, args, now, fetchFn));
}
export const weeklyTool = withErrors(weeklyRun);
