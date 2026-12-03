// The three MCP tools: schemas, descriptions and handler functions.
// Handlers are plain functions (env in, result out) so tests can call them without an MCP connection.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv, getActivities, shiftDate, todayFor, DEFAULT_TIMEZONE } from "./intervals";
import { MAP_ACTIVITY_FIELDS, buildSnapshot, mapActivity, sortNewestFirst, wellnessFieldsAvailable, wellnessWithFallback } from "./snapshot";
import { stripEmpty } from "./clean";
import { DUPLICATE_FIELDS, canEditFeedback, loadOf, sourceOf, splitDuplicates } from "./duplicates";
import { asOf, toLocalTimestamp } from "./time";
import { getBestEfforts } from "./besteffort";
import { getActivityData, getIntervals, getSegments, summariseActivity } from "./activity";
import { buildSettings, getSportSettings } from "./settings";
import { readinessFromRecords } from "./readiness";
import { DEFAULT_DAYS_AHEAD, DEFAULT_DAYS_BACK, MAX_DAYS_AHEAD, MAX_DAYS_BACK, getCalendar, getNextRace } from "./calendar";
import { DEFAULT_TARGET, DEFAULT_WEEKS, MAX_WEEKS, getWeeklySummary } from "./weekly";
import { DEFAULT_DURATIONS, DEFAULT_WINDOWS, MAX_DURATIONS, MAX_DURATION_SECS, MAX_WINDOWS, MAX_WINDOW_DAYS, getPowerCurve } from "./powercurve";
import { DEFAULT_DURATIONS as HR_DEFAULT_DURATIONS, DEFAULT_WINDOWS as HR_DEFAULT_WINDOWS, HR_TYPES, MAX_DURATIONS as HR_MAX_DURATIONS, MAX_DURATION_SECS as HR_MAX_DURATION_SECS, MAX_WINDOWS as HR_MAX_WINDOWS, MAX_WINDOW_DAYS as HR_MAX_WINDOW_DAYS, getHrCurve } from "./hrcurve";
import { DEFAULT_LIMIT as SIM_DEFAULT_LIMIT, DEFAULT_MAX_MINUTES, DEFAULT_MAX_PCT_FTP, DEFAULT_MIN_MINUTES, DEFAULT_MIN_PCT_FTP, MAX_LIMIT as SIM_MAX_LIMIT, DEFAULT_TYPE as SIM_DEFAULT_TYPE, DEFAULT_DETAIL_LIMIT as SIM_DEFAULT_DETAIL, MAX_DETAIL_LIMIT as SIM_MAX_DETAIL, MAX_MINUTES, MAX_PCT_FTP, MIN_MINUTES as SIM_MIN_MINUTES, MIN_PCT_FTP, SEARCH_TYPES, findSimilarEfforts } from "./intervalsearch";
import { DEFAULT_DAYS_FOR_5K, DEFAULT_WINDOWS as PACE_DEFAULT_WINDOWS, MAX_DAYS_FOR_5K, MAX_WINDOWS as PACE_MAX_WINDOWS, MAX_WINDOW_DAYS as PACE_MAX_WINDOW_DAYS, getRunPace } from "./pace";
import { getActivityWindow } from "./window";
import { BUCKET_WATTS, DEFAULT_WINDOW_DAYS, FLAT_BPM, MAX_WINDOW_DAYS as MAX_AEROBIC_DAYS, MIN_MINUTES, getAerobicEfficiency } from "./aerobic";
import { DEFAULT_TREND_DAYS, MAX_TREND_DAYS, METRICS, getTrends } from "./trends";

// The one-line pointer each read-tool description carries instead of the glossary text.
const GLOSSARY_POINTER = "Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.";

export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 90;

// Explains the jargon once. It is sent as the MCP server `instructions`, not repeated in every tool description.
export const GLOSSARY =
  "Units: weight in kg, restingHR and avgHR in bpm, hrv in ms, sleepSecs/movingTimeSecs in seconds, " +
  "distanceMetres and elevationGain in metres, eftp in W (watts), calories in kcal. " +
  "CTL = fitness (training load weighted over the last 42 days). " +
  "ATL = fatigue (training load weighted over the last 7 days). " +
  "Form = CTL - ATL (negative means tired, positive means fresh). " +
  "rampRate = how fast CTL is rising or falling (CTL points per week). " +
  "hrZoneTimes = seconds spent in each heart-rate zone, Zone 1 first. " +
  "trainingLoad = the activity's training load (icu_training_load) that feeds CTL/ATL: power-based when the activity has power, otherwise heart-rate based. " +
  "hrLoad = heart-rate load only (can differ a lot from trainingLoad on a power ride). " +
  "avgPower and normalisedPower in W (watts), only on activities with power. " +
  "source = where the activity came from (e.g. ZWIFT, STRAVA); can_edit_feedback = false for Strava-imported activities, which RPE / feel / tags cannot be written to.";

// Fields may be missing in intervals.icu data. Tool output leaves empty fields out entirely
// (see stripEmpty in clean.ts), so they are optional here, never null.
const num = z.number().optional();
// Every tool response carries this (spec Principle 4).
const AS_OF = z.string().describe("When this response was produced: ISO 8601 local time with offset, e.g. 2026-11-30T21:40:00+00:00 (+01:00 in summer)");
const activitySchema = z.object({
  date: z.string().optional().describe("Local date, YYYY-MM-DD"),
  startLocal: z.string().optional().describe("Start time, local (athlete's timezone), e.g. 2026-06-14T07:30:00"),
  name: z.string().optional(),
  type: z.string().optional().describe("e.g. Run, Ride"),
  movingTimeSecs: num.describe("seconds"),
  distanceMetres: num.describe("metres"),
  avgHR: num.describe("bpm"),
  trainingLoad: num.describe("icu_training_load: the load that feeds CTL/ATL (power-based when power exists, else HR-based)"),
  hrLoad: num.describe("heart-rate load only; not what feeds CTL/ATL on a power ride"),
  avgPower: num.describe("W, average power (icu_average_watts)"),
  normalisedPower: num.describe("W, normalised power (icu_weighted_avg_watts)"),
  eftp: num.describe("W"),
  calories: num.describe("kcal"),
  elevationGain: num.describe("metres"),
  hrZoneTimes: z.array(z.number()).optional().describe("seconds per HR zone, Zone 1 first"),
  source: z.string().optional().describe("Where the activity came from, e.g. ZWIFT, STRAVA, GARMIN_CONNECT, OAUTH_CLIENT (first of source / oauth_client_name / device_name)"),
  can_edit_feedback: z.boolean().optional().describe("false for Strava-imported activities: RPE, feel and tags cannot be written to them through the API"),
});

const flag = z.boolean().optional();
const formZoneSchema = z.enum(["transition", "fresh", "grey", "optimal", "high_risk"]);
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
  // Added by issue #45 (read from intervals.icu sport-settings).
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

export const listOutput = {
  as_of: AS_OF,
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  count: z.number(),
  duplicates_excluded: z.number().describe("How many probable duplicates were left out (0 when include_duplicates is true)"),
  activities: z.array(activitySchema).describe("Newest first; [] if none"),
};

export const listInput = {
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_DAYS)
    .default(DEFAULT_DAYS)
    .describe(`How many days back to look (default ${DEFAULT_DAYS}, max ${MAX_DAYS})`),
  type: z.union([z.string(), z.array(z.string())]).optional().describe(
    'Only this activity type, exactly as intervals.icu names it, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; or a list of types',
  ),
  include_duplicates: z.boolean().optional().describe("true = also list probable duplicates (default false: they are left out)"),
};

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

export const weeklyInput = {
  weeks: z.number().int().min(1).max(MAX_WEEKS).optional().describe(`How many ISO weeks (Monday to Sunday), the current one included (default ${DEFAULT_WEEKS}, max ${MAX_WEEKS})`),
  target: z.number().min(0).optional().describe(`Sessions per week to count as a hit (default ${DEFAULT_TARGET})`),
};

const sportTotals = z.object({ hours: z.number(), distance_km: z.number(), load: z.number().describe("icu_training_load") });
const weekSchema = z.object({
  week_start: z.string().describe("Monday, YYYY-MM-DD"),
  in_progress: z.boolean().describe("true for the current week, which is not finished"),
  sessions: z.number().describe("Rides + runs + strength sessions of 15+ min; duplicates and walks excluded"),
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

export const calendarInput = {
  days_back: z.number().int().min(0).max(MAX_DAYS_BACK).optional().describe(`Days before today to include (default ${DEFAULT_DAYS_BACK}, max ${MAX_DAYS_BACK})`),
  days_ahead: z.number().int().min(0).max(MAX_DAYS_AHEAD).optional().describe(`Days after today to include (default ${DEFAULT_DAYS_AHEAD}, max ${MAX_DAYS_AHEAD})`),
};
export const calendarOutput = {
  as_of: AS_OF,
  from: z.string().describe("YYYY-MM-DD, athlete local date"),
  to: z.string().describe("YYYY-MM-DD, athlete local date"),
  days_back: z.number(), days_ahead: z.number(),
  count: z.number().optional(),
  events: z.array(z.object({
    id: z.union([z.string(), z.number()]).optional(),
    uid: z.string().optional().describe("intervals.icu's own opaque id (a UUID it assigns itself). Never use it to recognise our entries"),
    external_id: z.string().optional().describe("Starts with `gman-` for entries this connector created"),
    key: z.string().optional().describe("Same as external_id: the identity of an entry this connector created (`gman-...`)"),
    category: z.enum(["RACE_A", "RACE_B", "RACE_C", "SICK", "INJURED", "HOLIDAY", "NOTE"]),
    start_date_local: z.string().describe("Local date-time; the date is the first 10 characters"),
    end_date_local: z.string().optional().describe("Only on multi-day entries"),
    name: z.string().optional(),
    description: z.string().optional().describe("Cut at 1000 characters"),
    type: z.string().optional().describe("Sport, for races"),
    tags: z.array(z.string()).describe("Tags on the entry; `g-man` marks entries this connector created"),
    gman_owned: z.boolean().describe("true when external_id starts with `gman-` AND the tag `g-man` is present (the uid is ignored): the connector may change these; every other entry belongs to the athlete"),
  })).optional().describe("Oldest first; [] means the calendar is empty for these dates. Omitted when calendar_unavailable"),
  calendar_unavailable: z.boolean().optional().describe("true = intervals.icu could not be read; an absent `events` does NOT mean an empty calendar"),
};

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

// Tool descriptions, with dates described in the athlete's timezone (the TIMEZONE var).
export function buildToolDescriptions(tz: string = DEFAULT_TIMEZONE) {
  return {
  get_activity_window:
    "Stats for PART of one ride, picked by id. start and end are seconds from the start of the ride (unit \"seconds\", the default) or metres from the start (unit \"metres\"); " +
    "end is optional and defaults to the end of the ride. Returns duration, average and normalised power (30 s rolling average, 4th power), average and max HR, " +
    "power_hr (average power / average HR) and decoupling_pct for that window only. " +
    "Decoupling compares Power:HR of the first half of the window with the second half: (first - second) / first x 100. Positive = drift (HR rose for the same power, i.e. fatigue or heat); about 0 or negative = steady. " +
    "Use it to (1) read decoupling WITHOUT a post-race cooldown or warm-up: set end (or start) to clip it out, and (2) split out a climb or a hard section for a race debrief, by seconds or by a distance range. " +
    "The numbers come from intervals.icu's own interval-stats (`source: \"interval-stats\"`), which also adds max_watts, average_watts_kg, intensity (% of FTP), training_load, joules, joules_above_ftp, min_heartrate, wbal_start / wbal_end (W' balance in joules at the start and end: use them to see how much of W' a climb or an effort used), average_cadence, zone, average_gradient and total_elevation_gain. " +
    "If interval-stats cannot be read the numbers are worked out from the ride's second-by-second data instead (`source: \"streams (fallback)\"`) and those extra fields are missing. " +
    "Power fields are left out if the ride has no power; a window in metres needs a distance stream. " +
    "Errors: window outside the ride, end not after start, or shorter than 60 s. " + GLOSSARY_POINTER,
  get_calendar:
    `The athlete's intervals.icu calendar context: races (RACE_A = main goal, RACE_B, RACE_C), illness (SICK), injury (INJURED), holidays (HOLIDAY) and notes (NOTE), from days_back days ago (default ${DEFAULT_DAYS_BACK}) to days_ahead days ahead (default ${DEFAULT_DAYS_AHEAD}), ${tz} dates. ` +
    "Use it before planning or judging load: a holiday, illness or injury explains a gap or a low week, and a race sets the target date (get_snapshot also gives next_race and days_to_next_race). " +
    "Each event has id, uid (intervals.icu's own opaque id, never relied on), external_id and its copy `key`, start_date_local, end_date_local (EXCLUSIVE: the entry ends at the start of that day, so 2026-09-20T00:00:00 means it covers up to and including 19 Sep; intervals.icu also adds it to single-day entries as start + 1 day), last_day (the last day the entry covers, YYYY-MM-DD = end_date_local minus 1 day; present whenever end_date_local is: tell the athlete this date, never end_date_local), category, name, description, type, tags and gman_owned (true for entries created by this connector: key / external_id starting `gman-` AND tag `g-man`; everything else is the athlete's own and must not be changed). " +
    "Planned workouts and training-plan entries are never included. `events: []` means nothing is on the calendar for those dates; `calendar_unavailable: true` means it could not be read (say so, do not assume it is empty). " + GLOSSARY_POINTER,
  get_power_curve:
    `Best power (watts) for each window in days (default ${DEFAULT_WINDOWS.join(" and ")}, each ending today, ${tz} dates) at each duration ` +
    `(default 5 s, 1, 3, 5, 10, 20 and 60 min), with the local date and activity id where each best was set. Use get_activity with that id for detail. ` +
    "INDOOR ONLY by rule: only non-duplicate rides with real power count (a watts stream or device_watts true), because the athlete has no outdoor power meter; " +
    "type and trainer are never used. A duration with no data is left out of bests. `source` says which data path was used; excluded_efforts counts bests set by a duplicate or a ride without power. " +
    GLOSSARY_POINTER,
  get_hr_curve:
    `Best SUSTAINED HEART RATE (bpm) for each window in days (default ${HR_DEFAULT_WINDOWS.join(" and ")}, each ending today) at each duration (default 5, 20 and 60 min), ` +
    "with the local date and activity id of each best, for sport type VirtualRide (default), Ride or Run. " +
    "Use it to check a threshold-HR (LTHR) change intervals.icu made automatically (e.g. 161 to 163) against history: compare it with the best 20-minute HR. " +
    "ROUGH GUIDE ONLY, not a rule: best 20-minute HR x about 0.95 is near LTHR (a hard solo effort is needed for it to mean anything). " +
    "A duration with no data is left out of bests. `hr_curve_unavailable: true` means intervals.icu could not be read: say so rather than guessing. " +
    "Read-only, one request. For power use get_power_curve. " + GLOSSARY_POINTER,
  find_similar_efforts:
    `Find every activity with an interval of a given length and intensity, to compare like-for-like efforts over time (newest first). Defaults: interval type ${SIM_DEFAULT_TYPE}, ${DEFAULT_MIN_MINUTES} to ${DEFAULT_MAX_MINUTES} minutes (wide because intervals.icu often splits a 20-minute test into slightly shorter pieces) at ${DEFAULT_MIN_PCT_FTP} to ${DEFAULT_MAX_PCT_FTP}% of FTP, i.e. roughly 20-minute threshold efforts such as FTP tests and long climbs (The Grade, Spiral Summit). ` +
    `Inputs: min_minutes/max_minutes (${SIM_MIN_MINUTES} to ${MAX_MINUTES}), min_pct_ftp/max_pct_ftp (${MIN_PCT_FTP} to ${MAX_PCT_FTP}), optional type (AUTO, POWER, HR, PACE), min_reps/max_reps, limit (default ${SIM_DEFAULT_LIMIT}, max ${SIM_MAX_LIMIT}), detail_limit (default ${SIM_DEFAULT_DETAIL}, max ${SIM_MAX_DETAIL}). ` +
    "Each row in `efforts` is an activity: id, date, name, type, ftp (the FTP on that day) and `best_interval` = its best matching work interval (label, start_secs, duration_secs, avg_watts, intensity_pct as % of FTP, avg_hr, np): the highest average power in range, or the longest in range if none fits the intensity. `best_interval.source` says where it came from: detected_interval = one of Intervals' own detected work intervals; best_effort = no detected interval was the searched length (typical for a team time trial, which Intervals splits into short pulls), so it is the ride's best stretch of the target length (20 minutes if that is inside the searched range, else the midpoint) from the power data: duration_secs, start_secs, avg_watts, avg_hr, intensity_pct. A best_effort is NOT filtered by % FTP: `outside_intensity_range: true` flags one outside the asked range, so say so when comparing. A ride shorter than the target or without power gets no best_interval. Use it for like-for-like comparison of time, average power, % FTP and average HR across dates. " +
    "Only the newest detail_limit rows get a best_interval (all rows share one extra request; rows with no detected interval of the searched length cost up to 2 more each); `detail_omitted` says how many rows were left as summary, so call again with a narrower search or use get_activity (include_intervals) on one. `best_interval_unavailable: true` on a row means only that activity's intervals could not be read. " +
    "When nothing matches, `efforts` is empty with a `note` and a `suggestion` (a concrete wider search): widen the search (e.g. 12 to 35 minutes at 85 to 115% of FTP, or type AUTO) and try again rather than concluding there are no efforts. " +
    "`probable_duplicate_of` marks a row that probably copies another row (HealthFit etc.); it is only checked among the rows returned, so a copy may go unmarked. " +
    "`interval_search_unavailable: true` means intervals.icu could not be searched: say so rather than guessing. Read-only, at most 1 + 3 x detail_limit requests (46 at the maximum). " + GLOSSARY_POINTER,
  get_run_pace:
    `RUNNING pace, read-only. Use it for running and parkrun (5 km) progress and for race-pace guidance from threshold pace. Returns: (1) the best time and pace (min/km, m:ss) for 1 km, 5 km and 10 km in each window in days (default ${PACE_DEFAULT_WINDOWS.join(" and ")}, each ending today), with the date and activity id; a distance with no data is left out; ` +
    `(2) efforts_5k: the best 5 km inside each run, newest first, up to 10, over the last days_for_5k days (default ${DEFAULT_DAYS_FOR_5K}, max ${MAX_DAYS_FOR_5K}); (3) threshold_pace from the Run sport settings, as min/km (pace_units is the unit intervals.icu displays). ` +
    "The athlete only runs occasionally, so empty results are normal: a window with no runs has no bests and note 'no runs in this window'; empty efforts_5k has efforts_5k_note. Say so plainly, do not invent times. " +
    "pace_curve_unavailable / efforts_5k_unavailable / threshold_pace_unavailable mean that part could not be read: say so rather than guessing, the other parts still stand. Race pace guidance is a rough guide from threshold pace and recent bests, not a rule. " +
    "Read-only. For cycling use get_power_curve. " + GLOSSARY_POINTER,
  get_aerobic_efficiency:
    `Is the athlete's aerobic fitness improving? Compares HEART RATE at the same POWER over the last window_days days (default ${DEFAULT_WINDOW_DAYS}, max ${MAX_AEROBIC_DAYS}, ${tz} dates) with the window_days days before that, for the power buckets ${BUCKET_WATTS.join(", ")} W. ` +
    "A LOWER heart rate at the same power means fitter. Each bucket has `current` and `previous` ({bpm, minutes of data behind it}); a bucket with under " + MIN_MINUTES + " minutes in a window is ignored (that side is left out, so there is no change). " +
    `When both sides exist: change_bpm (current minus previous; negative = heart rate fell = better) and direction: down (better), up (worse) or flat (within ${FLAT_BPM} bpm, our own band, not a coach-agreed one: treat flat as noise). ` +
    "Quote the minutes so the athlete can judge how solid each figure is. Indoor rides only (Zwift: asked as sport type VirtualRide; only rides with a power stream can contribute). " +
    "Use it for 'is my Z2 getting easier?' questions; get_trends z2_efficiency gives the per-ride view. " +
    "`aerobic_efficiency_unavailable: true` means intervals.icu could not be read (no buckets): say so rather than guessing. Two requests. " + GLOSSARY_POINTER,
  get_snapshot:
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
    "readiness.form has value (CTL - ATL), percent, zone (transition >+20, fresh +5..+20, grey -10..+5, optimal -30..-10, high_risk <-30) and mode (percent or absolute). " +
    "hrv.recorded_today / restingHR.recorded_today / sleep.recorded_last_night say whether last night was recorded; hrv.last_known, restingHR.last_known and sleep.last_known give older readings with dates, as context only. " +
    "Red = 2+ flags or form_high_risk; amber = 1 flag; green = none. A flag that is missing from the output is UNKNOWN (no data, e.g. watch not worn), not false; " +
    "unknown_flags counts them, so say when the status rests on incomplete data. " +
    "Overnight metrics (sleep, HRV, resting HR) are stored on the wake-up date and usually sync by about 10am local time: hrv.status / restingHR.status / sleep.status is recorded, pending (missing before 10:00 local: probably not synced yet, say 'pending' and suggest checking later, do NOT call it a missed night) or not_recorded (missing from 10:00 on). " +
    "pending_flags counts flags unknown only because of pending values; unknown_flags excludes them. Pending and unknown flags never count towards the status, so a GREEN with pending flags can still change once they sync. " +
    "`next_race` ({name, date, category, days_until}) and `days_to_next_race` give the next race on the intervals.icu calendar (RACE_A/B/C, today counts, within a year); both are left out when none is booked, and `calendar_unavailable: true` means the calendar could not be read (then say you don't know, not that there is no race). Use get_calendar for illness, injury, holidays and notes. " +
    "`wellness` also carries, ONLY when today's record has them: avgSleepingHR, sleepScore, sleepQuality, hrvSDNN, respiration, spO2, readiness (the device's own score), soreness, fatigue, stress, mood, motivation, injury, comments and vo2max. Missing means not recorded, never zero. Scales and direction (is a high soreness bad?) are not confirmed yet, so quote the numbers without interpreting them. " +
    "`wellness_fields_available` reports, for each of those fields, on how many of the last 30 days it has data (`days_with_data`, out of `days_with_record`). It is information only and does not change `readiness`. " +
    GLOSSARY_POINTER,
  get_activity:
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
    GLOSSARY_POINTER,
  list_activities:
    `List activities for the last N days (default ${DEFAULT_DAYS}, max ${MAX_DAYS}), newest first. ` +
    "Probable duplicates (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out unless include_duplicates is true. " +
    'Optional `type` keeps only that intervals.icu activity type (exact name, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; a list of types also works). ' +
    GLOSSARY_POINTER,
  get_weekly_summary:
    `Consistency per ISO week (Monday to Sunday, ${tz}) for the last N weeks (default ${DEFAULT_WEEKS}, max ${MAX_WEEKS}), oldest first; the current week is included with in_progress true. ` +
    `Optional target = sessions per week that count as a hit (default ${DEFAULT_TARGET}). ` +
    "SESSION COUNT RULES (report them this way): a session is a ride (Ride, VirtualRide, GravelRide etc.), a run (Run, VirtualRun, TrailRun; parkrun is a run) " +
    "or a strength session (type WeightTraining) of 15 minutes or more. Walks and hikes do NOT count, a strength session under 15 minutes does NOT count, and flagged duplicates (e.g. HealthFit copies) are left out of everything. " +
    "counts_by_type lists every non-duplicate activity by type, including the ones that do not count. " +
    "Per week: week_start, sessions, target, hit (sessions >= target), by_sport {ride, run, strength} each with hours, distance_km and load (icu_training_load; counted sessions only), strength_sessions, " +
    "and time_in_zone: power_secs (seconds in power zones 1.., indoor rides) and hr_secs (seconds in HR zones 1.., outdoor rides and runs). " +
    "Indoor or outdoor is decided from the recording's streams only: a ride with a power (watts) stream is indoor, because the athlete has no outdoor power meter (Zwift rides also carry a virtual latlng stream, so GPS can't be used); the type name and trainer flag are never used. " +
    "Empty weeks are present with zeros. current_streak = completed weeks in a row (most recent first) that hit the target; the in-progress week adds 1 only once it has hit, and a week still short of target does not break the streak. " +
    "this_week = {sessions, target, remaining}. The streak can only look back as far as the weeks requested, so ask for more weeks for a long streak. " +
    "PLANNED VS DONE (current week only): `planned` lists the sessions this connector wrote to the calendar with write_week_plan (external_id gman-<ISO week>-<day>-<slug>, tag g-man): per session key (that external_id; pass it to update_planned_session / remove_planned_session), uid (intervals.icu's own opaque id, ignore it), date, day, kind (anchor = WORKOUT, bonus = NOTE), name, type, done and matched_activity, plus anchors_planned, anchors_done, bonus_planned, bonus_done (also top-level anchors_planned and anchors_done). " +
    "done is true when an activity happened the SAME DAY in the SAME SPORT FAMILY (any ride type for Ride or VirtualRide, Run, WeightTraining of 15+ minutes); it does not judge whether the workout was followed. done left out = cannot tell (no sport on the planned session, e.g. a bonus note). " +
    "planned is empty when nothing is planned; planned_unavailable true means the calendar could not be read (the rest is unaffected). " + GLOSSARY_POINTER,
  get_trends:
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
    "direction is omitted when there is not enough data. Empty fields are left out of all tool output. " + GLOSSARY_POINTER,
  };
}

export const toolDescriptions = buildToolDescriptions();

// Arrays that stay as [] when empty: "none" is a real answer for these lists.
const KEEP_EMPTY = new Set(["recentActivities", "activities", "series", "possible_duplicates", "weeks", "events", "efforts", "efforts_5k"]);

// Wrap a result as an MCP tool response: structured data plus the same JSON as text.
// Adds as_of (local time) and strips empty fields with the one shared helper (clean.ts).
// stripEmpty also does the JSON round-trip's job: no undefined fields reach the output.
function ok(env: IntervalsEnv, now: Date, data: object) {
  const structuredContent = stripEmpty({ as_of: asOf(now, env.TIMEZONE), ...data }, KEEP_EMPTY) as Record<string, unknown>;
  return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

// Timestamps in a raw intervals.icu activity that are UTC and get converted to local time.
// ASSUMPTION: these names exist on activity records (check against real data). start_date_local is
// already local so it is left alone. Unlisted fields pass through untouched.
const UTC_ACTIVITY_TIMESTAMPS = ["start_date", "icu_sync_date", "analyzed", "updated", "created"];

function localiseRawActivity(a: any, env: IntervalsEnv) {
  const out = { ...a };
  for (const f of UTC_ACTIVITY_TIMESTAMPS) if (f in out) out[f] = toLocalTimestamp(out[f], env.TIMEZONE);
  return out;
}

// Tool view of an activity: the shared activity mapping plus the local start time.
// What list_activities asks intervals.icu for: the mapped summary and what duplicate detection reads (start_date_local is in both).
export const LIST_ACTIVITY_FIELDS: readonly string[] = [...new Set([...MAP_ACTIVITY_FIELDS, ...DUPLICATE_FIELDS])];

const toolActivity = (a: any) => ({ ...mapActivity(a), startLocal: a.start_date_local });

// Turn a thrown error into an MCP tool error (instead of crashing the request).
function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
}

export async function snapshotTool(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  try {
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
      // Today's value, else yesterday's, with the date of each (the page JSON keeps today only).
      ...wellnessWithFallback(snapshot.wellness, snapshot.date, wellnessToday, wellnessDays, now, env.TIMEZONE || undefined),
      wellness_fields_available: wellnessFieldsAvailable(wellnessRecords as any[], snapshot.date),
      ...nextRace,
      readiness,
      settings: buildSettings(rawActivities, sportSettings, env.TIMEZONE || undefined),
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
  } catch (err) {
    return fail(err);
  }
}

export async function activityTool(
  env: IntervalsEnv,
  args: { id: string; detail?: "summary" | "full"; include_intervals?: boolean; include_segments?: boolean; best_efforts?: number[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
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
  } catch (err) {
    return fail(err);
  }
}

export async function listActivitiesTool(
  env: IntervalsEnv,
  args: { days?: number; type?: string | string[]; include_duplicates?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    const days = Math.min(Math.max(Math.floor(args.days ?? DEFAULT_DAYS), 1), MAX_DAYS);
    const to = todayFor(env, now);
    const from = shiftDate(to, -days);
    const data = await getActivities(env, from, to, fetchFn, LIST_ACTIVITY_FIELDS);
    if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
    const { kept, duplicates } = args.include_duplicates ? { kept: data, duplicates: [] } : splitDuplicates(data);
    // Duplicates are found on the full list first (a copy can carry a different type), then the type filter applies.
    const wanted = (Array.isArray(args.type) ? args.type : args.type ? [args.type] : []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const shown = wanted.length ? kept.filter((a: any) => wanted.includes(String(a?.type ?? "").toLowerCase())) : kept;
    return ok(env, now, {
      days, from, to, count: shown.length, duplicates_excluded: duplicates.length,
      activities: sortNewestFirst(shown).map(toolActivity),
    });
  } catch (err) {
    return fail(err);
  }
}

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

export async function weeklyTool(
  env: IntervalsEnv,
  args: { weeks?: number; target?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getWeeklySummary(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}

export async function powerCurveTool(
  env: IntervalsEnv,
  args: { windows?: number[]; durations?: number[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getPowerCurve(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}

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

export async function similarEffortsTool(
  env: IntervalsEnv,
  args: Parameters<typeof findSimilarEfforts>[1],
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await findSimilarEfforts(env, args, fetchFn));
  } catch (err) {
    return fail(err);
  }
}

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

export async function calendarTool(
  env: IntervalsEnv,
  args: { days_back?: number; days_ahead?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getCalendar(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
