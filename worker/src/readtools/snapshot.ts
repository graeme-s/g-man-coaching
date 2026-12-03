// The get_snapshot tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv, shiftDate, timezoneOf } from "../intervals";
import { buildSnapshot, wellnessFieldsAvailable, wellnessWithFallback } from "../snapshot";
import { loadOf, sourceOf, splitDuplicates } from "../duplicates";
import { toLocalTimestamp } from "../time";
import { buildSettings, getSportSettings } from "../settings";
import { readinessFromRecords } from "../readiness";
import { getNextRace } from "../calendar";
import { num, AS_OF, activitySchema, formZoneSchema, GLOSSARY_POINTER } from "./schemas";
import { ok, withErrors, toolActivity } from "./shared";

const flag = z.boolean().optional();

const baselineFields = {
  days: z.number().optional().describe("Days of data in the 60-day window"),
  mean: num.describe("60-day mean; omitted if too little data"),
  today: num.describe("Today's record only (this is last night's reading: overnight values are stored on the wake-up date). Omitted if today has none"),
  status: z.enum(["recorded", "pending", "not_recorded"]).describe(
    "recorded = today's record has it; pending = missing but before 10:00 local time (probably not synced yet, check again later); not_recorded = missing from 10:00 on (watch not worn or sync failed)",
  ),
  recorded_today: z.boolean().describe("false = nothing recorded today (e.g. watch not worn), so the flag that needs it is unknown"),
  last_known: z.object({ value: z.number(), date: z.string() }).optional().describe(
    "Most recent reading in the last 14 days and its date (YYYY-MM-DD). The reading belongs to the night before that date. Context only: never feeds the flags",
  ),
  avg7: num.describe("7-day average"),
  reason: z.string().optional().describe("Why there is no baseline"),
};
const readinessSchema = z.object({
  status: z.enum(["green", "amber", "red"]).describe("green = no flags; amber = 1 flag; red = 2+ flags or form_high_risk. Known flags only"),
  unknown_flags: z.number().describe("How many of the 4 flags could not be worked out and are NOT pending: overnight values not recorded (from 10:00 local) plus other missing data. Excludes pending_flags"),
  pending_flags: z.number().describe("How many of the 4 flags are unknown only because sleep, HRV or resting HR has not synced yet (before 10:00 local). Expected to fill in; not counted in unknown_flags"),
  flags_total: z.number().describe("How many flags the status is judged on (4)"),
  thresholds: z.object({
    rhr_up_bpm: z.number(), rhr_up_days: z.number(), short_sleep_hours: z.number(), form_high_risk_below: z.number(),
    pending_until: z.string().describe("HH:MM local"), pending_until_text: z.string().describe("The same as people say it, e.g. 10am"),
  }).describe("The numbers the flags use, so clients need not copy them"),
  summary: z.string(),
  flags: z.object({
    hrv_low: flag.describe("Today's HRV is below the normal range (mean - 1 SD)"),
    rhr_up: flag.describe("Resting HR 5+ bpm above the 60-day mean on today AND yesterday. Unknown if today has no resting HR"),
    short_sleep: flag.describe("Last night under 6 h (today's record). Unknown if no sleep was recorded"),
    form_high_risk: flag.describe("Form zone is high_risk: form below -30, as a % of CTL in percent mode (default) or in points in absolute mode (see readiness.form.mode)"),
  }).optional().describe("A flag that is OMITTED is unknown (data missing), not false; omitted entirely if all four are unknown"),
  hrv: z.object({
    ...baselineFields,
    sd: num.describe("Sample standard deviation, ms"),
    low: num.describe("Normal range lower bound (mean - 1 SD)"),
    high: num.describe("Normal range upper bound (mean + 1 SD)"),
  }).optional(),
  restingHR: z.object({
    ...baselineFields,
    dates: z.array(z.string()).optional().describe("The two days rhr_up looks at: yesterday and today"),
  }).optional(),
  sleep: z.object({
    last_night_hours: num.describe("Hours slept last night, from today's wellness record only. Omitted if not recorded"),
    date: z.string().optional().describe("Wellness day the sleep came from (today), when recorded"),
    status: z.enum(["recorded", "pending", "not_recorded"]).describe(
      "recorded = sleep is on today's record; pending = missing but before 10:00 local time (probably not synced yet); not_recorded = missing from 10:00 on",
    ),
    recorded_last_night: z.boolean().describe("false = no sleep recorded for last night (e.g. watch not worn)"),
    last_known: z.object({ hours: z.number(), date: z.string() }).optional().describe(
      "Most recent sleep in the last 14 days; it is the night before `date`. Context only: never feeds short_sleep",
    ),
  }).optional(),
  form: z.object({
    value: num.describe("CTL - ATL (absolute points)"),
    percent: num.describe("(CTL - ATL) / CTL * 100; omitted if CTL is 0 or missing"),
    zone: formZoneSchema.optional().describe("Band under `mode`: transition (>+20), fresh (+5..+20), grey (-10..+5), optimal (-30..-10), high_risk (<-30)"),
    mode: z.enum(["percent", "absolute"]).describe("Which number the zone and form_high_risk use: percent of CTL (default) or absolute points (FORM_BAND_MODE)"),
    date: z.string().optional().describe("Day the form value is from"),
    bands: z.array(z.object({
      zone: formZoneSchema,
      from: z.number().optional().describe("Omitted = no lower limit"),
      to: z.number().optional().describe("Omitted = no upper limit"),
    })).describe("All zones, highest first, in the units of `mode`; edge rules as in `zone`"),
  }).optional(),
});

const zoneBand = z.object({ zone: z.number(), from: z.number(), to: z.number().optional().describe("Omitted = no upper limit") });
const sportSettings = z.object({
  ftp: num.describe("W"),
  lthr: num.describe("bpm"),
  max_hr: num.describe("bpm"),
  resting_hr: num.describe("bpm"),
  weight: num.describe("kg"),
  hr_zones: z.array(zoneBand).optional().describe("Heart-rate zones in bpm (from/to)"),
  power_zones: z.array(z.object({
    zone: z.number(),
    from_pct: z.number().describe("% of FTP"),
    to_pct: z.number().optional().describe("% of FTP; omitted = no upper limit"),
    from_watts: num.describe("W, from this sport's FTP"),
    to_watts: num.describe("W"),
    from_watts_indoor: num.describe("W, from indoor_ftp (only when indoor_ftp is set)"),
    to_watts_indoor: num.describe("W, from indoor_ftp"),
  })).optional(),
  source_activity: z.object({ id: z.union([z.string(), z.number()]).optional(), date: z.string().optional() }).optional().describe("The activity weight / resting HR were read from (and ftp, lthr, zones when source is the fallback)"),
  // Read from intervals.icu sport-settings.
  types: z.array(z.string()).optional().describe("Sport types the intervals.icu settings entry covers"),
  indoor_ftp: num.describe("W. INDOOR FTP (Zwift / VirtualRide). `ftp` is the OUTDOOR FTP. Only from sport-settings; omitted when not set"),
  w_prime: num.describe("J"),
  p_max: num.describe("W"),
  hr_zone_names: z.array(z.string()).optional(),
  power_zone_names: z.array(z.string()).optional(),
  sweet_spot_min: num.describe("% of FTP (assumed)"),
  sweet_spot_max: num.describe("% of FTP (assumed)"),
  threshold_pace: num.describe("Run threshold pace, as stored by intervals.icu (assumed m/s)"),
  pace_units: z.string().optional(),
  updated: z.string().optional().describe("When these sport settings were last edited in intervals.icu (local time)"),
});
const settingsSchema = z.object({
  weight: num.describe("kg; icu_weight of the most recent source activity"),
  sports: z.object({ VirtualRide: sportSettings.optional(), Ride: sportSettings.optional(), Run: sportSettings.optional() }).optional().describe("Omitted if no sport has recent activity"),
  missing_sports: z.array(z.string()).optional().describe("Sports with no settings at all (no sport-settings entry and, in fallback, no activity in the last 14 days)"),
  source: z.enum(["sport-settings", "activities (fallback)"]).optional().describe("Where the settings came from"),
  sport_settings_unavailable: z.boolean().optional().describe("true = the intervals.icu sport-settings call failed or was empty, so these are the activity-derived settings and may lag a recent change"),
});

export const snapshotOutput = {
  as_of: AS_OF,
  date: z.string().describe("Today, YYYY-MM-DD (athlete's timezone)"),
  timezone: z.string().describe("The athlete's timezone (IANA name); all local times and dates here use it"),
  last_activity_sync: z.string().optional().describe(
    "When activity data last arrived from intervals.icu (local time). PROXY if sync_source.activity says so: " +
    "then it is the start time of the newest activity, not a real sync time. Omitted if there are no activities.",
  ),
  last_wellness_sync: z.string().optional().describe(
    "When wellness data (weight, HRV, sleep...) last arrived from intervals.icu (local time). PROXY if " +
    "sync_source.wellness says so: then it is just the date of the newest wellness record with data. Omitted if none.",
  ),
  sync_source: z.object({
    activity: z.string().optional().describe("intervals.icu field the activity time came from; '(proxy...)' = fallback"),
    wellness: z.string().optional().describe("intervals.icu field the wellness time came from; '(proxy...)' = fallback"),
  }).optional().describe("Which intervals.icu fields the two sync times came from, so a proxy is never mistaken for a real sync time"),
  wellness: z.object({
    weight: num.describe("kg"),
    restingHR: num.describe("bpm"),
    hrv: num.describe("ms"),
    steps: num.describe("steps SO FAR TODAY (a running count, not a daily total; see steps_display)"),
    steps_as_of: z.string().optional().describe("When today's wellness record, and so the steps count, was last updated (local time)"),
    steps_yesterday: z.object({ value: z.number(), date: z.string() }).optional().describe("Yesterday's full step total, with its date"),
    steps_display: z.enum(["today", "yesterday"]).describe(
      "Which steps figure to headline: 'yesterday' (steps_yesterday) before 12:00 local time, 'today' (steps) from 12:00. Both values are always returned",
    ),
    sleepSecs: num.describe("seconds"),
    avgSleepingHR: num.describe("bpm; only when recorded"),
    sleepScore: num, sleepQuality: num,
    hrvSDNN: num.describe("ms; only when recorded"),
    respiration: num, spO2: num.describe("%"),
    readiness: num.describe("The device's own readiness score (not the `readiness` object below)"),
    soreness: num, fatigue: num, stress: num, mood: num, motivation: num, injury: num,
    comments: z.string().optional().describe("The athlete's wellness note for today"),
    vo2max: num,
  }).optional().describe(
    "Omitted if there is no wellness data. restingHR, hrv, sleepSecs and steps are TODAY's record only (sleep, HRV and resting HR on a date belong to the night before that date); `steps` is steps so far today (partial until the day ends): headline `steps_yesterday` while `steps_display` is 'yesterday' (before 12:00 local time), `steps` from midday; `steps_as_of` says when the count was last updated; " +
    "if today has none, the value is missing: nothing was recorded. Weight falls back to the most recent in 14 days (see wellness_dates)",
  ),
  wellness_dates: z.record(z.string(), z.string()).optional().describe(
    "Day the weight came from, e.g. {weight: '2026-11-30'} (weight falls back to the most recent in 14 days: it changes slowly)",
  ),
  wellness_last_known: z.record(z.string(), z.object({ value: z.number(), date: z.string() })).optional().describe(
    "Context only: the most recent hrv, restingHR, sleepSecs and steps within the last 14 days, each with its record date (sleep, HRV and resting HR on a date belong to the night before it). " +
    "Never use these as last night's values and they never feed readiness",
  ),
  wellness_fields_available: z.object({
    window_days: z.number().describe("Days looked at (30, ending today)"),
    from: z.string(), to: z.string(),
    days_with_record: z.number().describe("Days in the window that have any wellness record"),
    days_with_data: z.record(z.string(), z.number()).describe(
      "For each extra wellness field (avgSleepingHR, sleepScore, sleepQuality, hrvSDNN, respiration, spO2, readiness, soreness, fatigue, stress, mood, motivation, injury, comments, vo2max): on how many of those days it has data. 0 = never recorded in the window",
    ),
  }).optional().describe("Which extra wellness fields hold data, last 30 days. Information only: nothing here feeds readiness"),
  next_race: z.object({
    name: z.string().optional(),
    date: z.string().describe("Local date, YYYY-MM-DD"),
    category: z.enum(["RACE_A", "RACE_B", "RACE_C"]),
    days_until: z.number().describe("Whole days from today (0 = today)"),
  }).optional().describe("The next race on the intervals.icu calendar (today counts), within a year; omitted when none is booked"),
  days_to_next_race: z.number().optional().describe("Same as next_race.days_until"),
  calendar_unavailable: z.boolean().optional().describe("true = the calendar could not be read, so a missing next_race does NOT mean no race is booked"),
  fitness: z.object({
    ctl: num.describe("fitness"),
    atl: num.describe("fatigue"),
    rampRate: num,
  }).optional().describe("Omitted if there is no fitness data"),
  settings: settingsSchema.describe(
    "Athlete settings per sport (VirtualRide, Ride, Run), read from intervals.icu sport-settings (source 'sport-settings'): ftp (OUTDOOR), indoor_ftp (INDOOR / Zwift), lthr, max_hr, zones and names, w_prime, p_max, sweet spot, threshold_pace and `updated`. " +
    "If that call fails, settings fall back to the latest non-duplicate activity of each sport (source 'activities (fallback)', sport_settings_unavailable true). Zone boundaries are upper bounds read as contiguous zones.",
  ),
  readiness: readinessSchema.describe("Is today OK for a test or hard session? Computed from the last 60 days of wellness data"),
  recentActivities: z.array(activitySchema).describe("Last 14 days of activities, newest first, probable duplicates left out; [] if none"),
  possible_duplicates: z.array(z.object({
    id: z.union([z.string(), z.number()]).optional(),
    name: z.string().optional(),
    date: z.string().optional().describe("Local date, YYYY-MM-DD"),
    source: z.string().optional().describe("Recording app, e.g. HealthFit"),
    load: num.describe("Training load this duplicate adds in intervals.icu"),
    duplicate_of: z.union([z.string(), z.number()]).optional().describe("id of the activity it copies"),
  })).describe("Activities flagged as probable duplicates (never deleted); [] if none"),
  duplicate_load_7d: z.number().describe("Total load of possible_duplicates in the last 7 days (today and the 6 days before); 0 if none"),
};

// What the client reads about this tool, with dates in the athlete's timezone.
export const snapshotDescription = (tz: string) =>
  `Today's fitness (CTL, ATL, rampRate), wellness (weight, resting HR, HRV, steps, sleep). Sleep, HRV and resting HR stored on a date belong to the night BEFORE that date, so \`wellness\` holds TODAY's record only: if the athlete did not wear the watch, those values are missing and must NOT be reported as last night. Weight falls back to the most recent in 14 days (wellness_dates.weight says which day). \`wellness.steps\` is steps SO FAR today (not a daily total) with \`steps_as_of\` (when it was updated); \`wellness.steps_yesterday\` is yesterday's full total with its date; \`wellness.steps_display\` is "yesterday" before 12:00 ${tz} and "today" from 12:00, so quote the figure it names (and say which it is). \`wellness_last_known\` gives the latest hrv / restingHR / sleepSecs / steps with their dates, as context only (never as last night, never feeding the flags). ` +
  "It also gives the last 14 days of activities, from intervals.icu, plus last_activity_sync / last_wellness_sync (data freshness; " +
  "sync_source says whether each is a real sync time or a proxy). Every tool response has as_of (local time). " +
  "Probable duplicate activities (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out of recentActivities and listed in " +
  "possible_duplicates with the load each adds; duplicate_load_7d is their total load over the last 7 days. " +
  "LIMITATION: CTL, ATL and form come from intervals.icu and STILL INCLUDE duplicate load, so fatigue can look inflated by about duplicate_load_7d. " +
  "The fix is to delete the duplicate in intervals.icu; nothing is deleted automatically. " +
  "`settings` = the athlete's intervals.icu sport settings per sport (VirtualRide, Ride, Run): `ftp`, `indoor_ftp`, lthr, max_hr, HR zones (bpm), power zones (% of FTP and watts), zone names, w_prime, p_max, sweet spot, threshold_pace (Run), `updated` (when the settings were last edited), plus resting HR and current weight. " +
  "IMPORTANT: `ftp` is the OUTDOOR FTP and `indoor_ftp` is the INDOOR FTP. Indoor rides (Zwift / VirtualRide / trainer) are judged against `indoor_ftp`; outdoor Rides against `ftp`. They can legitimately differ (e.g. 263 outdoor vs 257 indoor), so always say which one you mean and never mix them; if `indoor_ftp` is missing, no separate indoor FTP is set and `ftp` applies to both. Power zone watts are from `ftp`; `from_watts_indoor` / `to_watts_indoor` are from `indoor_ftp` when set. " +
  "`settings.source` is 'sport-settings' normally. If it is 'activities (fallback)' (sport_settings_unavailable true) the values came from the latest activity of each sport in the last 14 days instead, have no indoor_ftp, and may lag a change made today; say so. A sport in settings.missing_sports has no settings. " +
  "`readiness` is the green/amber/red answer to 'does a test or hard session go ahead today?': USE IT whenever deciding that. " +
  "It compares today's (last night's) HRV and resting HR with 60-day baselines (hrv normal range = mean +/- 1 SD) and raises flags: " +
  "hrv_low, rhr_up (5+ bpm above baseline two days running), short_sleep (under 6 h last night), form_high_risk (form zone is high_risk: form below -30 as a PERCENTAGE OF CTL by default, i.e. (CTL - ATL) / CTL below -30%; or below -30 points if the worker is set to absolute mode). " +
  "readiness.form has value (CTL - ATL), percent, zone (transition >+20, fresh +5..+20, grey -10..+5, optimal -30..-10, high_risk <-30) mode (percent or absolute) and bands (every zone as {zone, from, to}, highest first, in the units of mode). " +
  "readiness.thresholds gives the numbers behind the flags and the overnight cut-off; readiness.flags_total is 4; `timezone` is the athlete's. " +
  "hrv.recorded_today / restingHR.recorded_today / sleep.recorded_last_night say whether last night was recorded; hrv.last_known, restingHR.last_known and sleep.last_known give older readings with dates, as context only. " +
  "Red = 2+ flags or form_high_risk; amber = 1 flag; green = none. A flag that is missing from the output is UNKNOWN (no data, e.g. watch not worn), not false; " +
  "unknown_flags counts them, so say when the status rests on incomplete data. " +
  "Overnight metrics (sleep, HRV, resting HR) are stored on the wake-up date and usually sync by about 10am local time: hrv.status / restingHR.status / sleep.status is recorded, pending (missing before 10:00 local: probably not synced yet, say 'pending' and suggest checking later, do NOT call it a missed night) or not_recorded (missing from 10:00 on). " +
  "pending_flags counts flags unknown only because of pending values; unknown_flags excludes them. Pending and unknown flags never count towards the status, so a GREEN with pending flags can still change once they sync. " +
  "`next_race` ({name, date, category, days_until}) and `days_to_next_race` give the next race on the intervals.icu calendar (RACE_A/B/C, today counts, within a year); both are left out when none is booked, and `calendar_unavailable: true` means the calendar could not be read (then say you don't know, not that there is no race). Use get_calendar for illness, injury, holidays and notes. " +
  "`wellness` also carries, ONLY when today's record has them: avgSleepingHR, sleepScore, sleepQuality, hrvSDNN, respiration, spO2, readiness (the device's own score), soreness, fatigue, stress, mood, motivation, injury, comments and vo2max. Missing means not recorded, never zero. Scales and direction (is a high soreness bad?) are not confirmed yet, so quote the numbers without interpreting them. " +
  "`wellness_fields_available` reports, for each of those fields, on how many of the last 30 days it has data (`days_with_data`, out of `days_with_record`). It is information only and does not change `readiness`. " +
  GLOSSARY_POINTER;

async function snapshotRun(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  // The 60-day wellness fetch inside buildSnapshot feeds today's record, the 14-day window, readiness and the availability report.
  // Sport-settings is one more read; it never throws, it just returns undefined on failure.
  // The next race is one more read; it never throws, it reports calendar_unavailable instead.
  const [{ snapshot, rawActivities, sync, wellnessToday, wellnessDays, wellnessRecords }, sportSettings, nextRace] = await Promise.all([
    buildSnapshot(env, now, fetchFn),
    getSportSettings(env, fetchFn),
    getNextRace(env, now, fetchFn),
  ]);
  const readiness = readinessFromRecords(env, wellnessRecords, now);
  // Duplicates are hidden here (tool layer only).
  const { kept, duplicates } = splitDuplicates(rawActivities);
  const possible_duplicates = duplicates.map(({ activity: a, original }) => ({
    id: a.id, name: a.name, date: a.start_date_local?.split("T")[0], source: sourceOf(a), load: loadOf(a), duplicate_of: original.id,
  }));
  // Last 7 days = today and the 6 days before, by local date.
  const since = shiftDate(snapshot.date, -6);
  const duplicate_load_7d = possible_duplicates.reduce((t, d) => (d.date && d.date >= since ? t + (d.load ?? 0) : t), 0);
  return ok(env, now, {
    ...snapshot,
    timezone: timezoneOf(env),
    // Today's value, else yesterday's, with the date of each.
    ...wellnessWithFallback(snapshot.wellness, snapshot.date, wellnessToday, wellnessDays, now, timezoneOf(env)),
    wellness_fields_available: wellnessFieldsAvailable(wellnessRecords as any[], snapshot.date),
    ...nextRace,
    readiness,
    settings: buildSettings(rawActivities, sportSettings, timezoneOf(env)),
    recentActivities: kept.map(toolActivity),
    possible_duplicates,
    duplicate_load_7d,
    // Real sync stamps are UTC and get converted. Proxy values (start_date_local, a plain date) are already local.
    last_activity_sync: sync.sync_source.activity?.includes("proxy")
      ? sync.last_activity_sync
      : toLocalTimestamp(sync.last_activity_sync, env.TIMEZONE),
    last_wellness_sync: toLocalTimestamp(sync.last_wellness_sync, env.TIMEZONE),
    sync_source: sync.sync_source,
  });
}
export const snapshotTool = withErrors(snapshotRun);
