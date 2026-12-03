// Builds the snapshot that Claude's MCP tools read (today's wellness, fitness and recent activities).
// Behaviour worth knowing: newest-first ordering, HRV field order, error checking, nulls for
// missing fields, the athlete's timezone for dates, and a check that fitness comes from a day with data.
import {
  HRV_FIELDS,
  type FetchFn,
  type IntervalsEnv,
  getActivities,
  getWellnessRange,
  shiftDate,
  todayFor,
} from "./intervals";
import { BASELINE_DAYS } from "./readiness";
import { DUPLICATE_FIELDS, canEditFeedback, sourceOf } from "./duplicates";
import { SETTINGS_ACTIVITY_FIELDS } from "./settings";
import { localHour, toLocalTimestamp } from "./time";

// Steps headline cut-off: before this local hour (Europe/London unless TIMEZONE says otherwise) today's step
// count is just a few early-morning steps, so the headline figure is yesterday's full total instead.
// From this hour on, the headline is today's count so far. Change it here only.
export const STEPS_SWITCH_HOUR = 12;

// Which steps figure is the headline right now: "yesterday" before the cut-off, "today" from it.
export function stepsDisplay(now: Date, timeZone?: string): "today" | "yesterday" {
  return localHour(now, timeZone || undefined) < STEPS_SWITCH_HOUR ? "yesterday" : "today";
}

// Today (athlete's timezone) and the date 14 days before, as YYYY-MM-DD.
function window14(env: IntervalsEnv, now: Date) {
  const today = todayFor(env, now);
  return { today, ago14: shiftDate(today, -14) };
}

// When an activity started: local start time, else the UTC one ("" if neither exists).
const startOf = (a: any): string => a?.start_date_local ?? a?.start_date ?? "";

// Newest first. ISO timestamps sort correctly as plain text. Returns a new array.
export function sortNewestFirst(acts: any[]): any[] {
  return acts.slice().sort((a, b) => startOf(b).localeCompare(startOf(a)));
}

// The activity fields mapActivity reads, plus `id`; `source` feeds source and can_edit_feedback.
// Keep in step with mapActivity below. A test runs it on a record that logs every field it touches.
export const MAP_ACTIVITY_FIELDS: readonly string[] = [
  "id", "source", "start_date_local", "name", "type", "moving_time", "icu_distance", "average_heartrate", "icu_training_load", "hr_load",
  "icu_average_watts", "icu_weighted_avg_watts", "icu_rolling_ftp", "calories", "total_elevation_gain", "icu_hr_zone_times",
];

// Rename intervals.icu activity fields to the names used in the snapshot. Missing fields become null.
// Shared by the snapshot and the MCP list_activities tool, so both show the same fields.
export function mapActivity(a: any) {
  return {
    date: a.start_date_local?.split("T")[0] ?? null,
    name: a.name ?? null,
    type: a.type ?? null,
    movingTimeSecs: a.moving_time ?? null,
    distanceMetres: a.icu_distance ?? null,
    avgHR: a.average_heartrate ?? null,
    // CONFIRMED (real data, 1 Dec 2026): `icu_training_load` is the load that feeds CTL/ATL (from power when the ride has it, else from heart rate).
    // `hr_load` is the heart-rate-only load, so for a power ride the two differ (ZRL race 24 Nov: hr_load 87, icu_training_load 66).
    trainingLoad: a.icu_training_load ?? null,
    hrLoad: a.hr_load ?? null,
    // `icu_average_watts` = average power (assumed name); `icu_weighted_avg_watts` = normalised power (CONFIRMED). Missing on rides without power.
    avgPower: a.icu_average_watts ?? null,
    normalisedPower: a.icu_weighted_avg_watts ?? null,
    eftp: a.icu_rolling_ftp ?? null,
    calories: a.calories ?? null,
    elevationGain: a.total_elevation_gain ?? null,
    hrZoneTimes: a.icu_hr_zone_times ?? null,
    // Where the activity came from (source / oauth_client_name / device_name, first present) and whether
    // set_activity_feedback can write RPE, feel and tags to it. False for Strava imports (the API refuses them).
    source: sourceOf(a) ?? null,
    can_edit_feedback: canEditFeedback(a),
  };
}

// ---------------------------------------------------------------------------------------------
// SYNC FRESHNESS: the field names below are the ONLY place we choose where intervals.icu keeps
// "when did this data last arrive". The tool also reports which field it used.
// Each list is tried in order; the first field present on a record wins.
// ---------------------------------------------------------------------------------------------
export const SYNC_FIELDS = {
  // CONFIRMED to exist (real data, 1 Dec 2026): activity `icu_sync_date` = when intervals.icu last synced/analysed the activity (UTC timestamp).
  // ASSUMPTION: activity `analyzed` = when the analysis finished (timestamp).
  // ASSUMPTION: activity `updated` = last edit time.
  activity: ["icu_sync_date", "analyzed", "updated"],
  // CONFIRMED to exist (real data, 1 Dec 2026): wellness record `updated` = when the day's record was last written (UTC timestamp).
  wellness: ["updated"],
} as const;

// The newest timestamp (as text) found in `records` under any of `fields`, plus which field gave it.
function newestStamp(records: any[], fields: readonly string[]) {
  let best: { value: string; field: string; ms: number } | undefined;
  for (const r of records) {
    const field = fields.find((f) => typeof r?.[f] === "string" && r[f] !== "");
    if (!field) continue;
    const text = r[field] as string;
    // Compare as real moments (a missing zone is treated as UTC, same as time.ts).
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) || !text.includes("T") ? text : text + "Z");
    if (!Number.isNaN(ms) && (!best || ms > best.ms)) best = { value: text, field, ms };
  }
  return best;
}

// When activity and wellness data last arrived. Uses the real sync fields when present; otherwise
// falls back to the newest record's own timestamp (activity start time / wellness day) = a PROXY:
// it shows how recent the newest record is, not when intervals.icu last synced.
export function syncFreshness(acts: any[], wellness: any[]) {
  const a = newestStamp(acts, SYNC_FIELDS.activity);
  const w = newestStamp(wellness, SYNC_FIELDS.wellness);
  const newestActStart = sortNewestFirst(acts)[0];
  // Wellness records have `id` = the day (YYYY-MM-DD). Only count days that actually hold data.
  const newestWellDay = wellness
    .filter((d) => Object.entries(d ?? {}).some(([k, v]) => k !== "id" && v != null))
    .map((d) => d.id as string | undefined)
    .filter((id): id is string => typeof id === "string")
    .sort()
    .pop();
  return {
    last_activity_sync: a?.value ?? (startOf(newestActStart) || undefined),
    last_wellness_sync: w?.value ?? newestWellDay,
    sync_source: {
      activity: a ? a.field : startOf(newestActStart) ? "start_date_local (proxy: newest activity start)" : undefined,
      wellness: w ? w.field : newestWellDay ? "id (proxy: newest wellness day with data)" : undefined,
    },
  };
}

// Extra readings for the MCP tools, on top of the basic snapshot.
// intervals.icu stores a night's sleep, HRV and resting HR on the day you WAKE UP. So yesterday's record is the night
// BEFORE last, and must never be presented as "last night". Rules:
//  - hrv, restingHR, sleepSecs and steps: TODAY's record only. If today has none, the value is simply missing.
//  - wellness_last_known: for context, the most recent record of each of those four in the last 14 days, with its date.
//  - weight changes slowly, so it keeps its fallback (most recent weight in 14 days) and says which day it came from.
const LAST_KNOWN_DAYS = 14;

// ---------------------------------------------------------------------------------------------
// EXTRA WELLNESS FIELDS (issue #53). Passed through in `wellness` ONLY when today's record has a value,
// and counted in `wellness_fields_available` over the last 30 days. Missing is missing: never turned into 0.
// Names are from the OpenAPI `Wellness` schema (not yet seen in a live response, so ASSUMPTIONS until the first
// availability report has been checked). Types: numbers, except `comments` (text).
//   avgSleepingHR (bpm), sleepScore, sleepQuality (whole number), hrvSDNN (ms), respiration, spO2 (%),
//   readiness (the device's own score; NOT our readiness), soreness / fatigue / stress / mood / motivation / injury
//   (whole numbers; scale and direction not yet calibrated: the coach sets them once by hand, see the write ticket),
//   comments (free text), vo2max.
// Note `hrvSDNN` is also one of the fallbacks for `hrv` (HRV_FIELDS); here it is shown as its own reading as well.
// ---------------------------------------------------------------------------------------------
export const EXTRA_WELLNESS_FIELDS = [
  "avgSleepingHR", "sleepScore", "sleepQuality", "hrvSDNN", "respiration", "spO2", "readiness",
  "soreness", "fatigue", "stress", "mood", "motivation", "injury", "comments", "vo2max",
] as const;
export const AVAILABILITY_DAYS = 30;

// A field "has data" when it is not null, undefined or empty text. A real 0 counts as data.
const hasValue = (v: unknown) => v !== null && v !== undefined && v !== "";

// How many of the last 30 days (today and the 29 before) have data for each extra field.
// `records` are wellness records (id = the day). Several records for one day count once.
export function wellnessFieldsAvailable(records: any[], today: string) {
  const from = shiftDate(today, -(AVAILABILITY_DAYS - 1));
  const days_with_data: Record<string, number> = Object.fromEntries(EXTRA_WELLNESS_FIELDS.map((f) => [f, 0]));
  const seen = new Set<string>();
  const counted = new Set<string>();
  for (const r of records) {
    const id = r?.id;
    if (typeof id !== "string" || id < from || id > today) continue;
    seen.add(id);
    for (const f of EXTRA_WELLNESS_FIELDS) {
      if (hasValue(r[f]) && !counted.has(`${f}|${id}`)) { counted.add(`${f}|${id}`); days_with_data[f]++; }
    }
  }
  return { window_days: AVAILABILITY_DAYS, from, to: today, days_with_record: seen.size, days_with_data };
}
export function wellnessWithFallback(
  snapshotWellness: Record<string, any>, today: string, todayRecord: any, days: any[],
  now: Date = new Date(), timeZone?: string,
) {
  // One reader per value, each returning a number or null. Sleep of 0 means "not recorded".
  const read: Record<string, (r: any) => number | null> = {
    hrv: (r) => HRV_FIELDS.map((f) => r?.[f]).find((v) => v != null) ?? null,
    restingHR: (r) => r?.restingHR ?? null,
    sleepSecs: (r) => (r?.sleepSecs > 0 ? r.sleepSecs : null),
    steps: (r) => r?.steps ?? null,
    weight: (r) => r?.weight ?? null,
  };
  const overnight = ["hrv", "restingHR", "sleepSecs", "steps"];
  const wellness: Record<string, any> = { ...snapshotWellness };
  const dates: Record<string, string> = {};

  // Overnight metrics: today's record only.
  for (const name of overnight) wellness[name] = read[name](todayRecord);

  // Steps: `steps` is the count SO FAR today (a running total, not a daily total). Alongside it:
  //  - steps_as_of: when today's wellness record was last updated (local time), i.e. how fresh the count is.
  //  - steps_yesterday: yesterday's full total with its date (from the same 14-day range, no extra call).
  //  - steps_display: which of the two is the headline figure: "yesterday" before STEPS_SWITCH_HOUR, "today" after.
  const updated = toLocalTimestamp(todayRecord?.updated, timeZone);
  if (wellness.steps !== null && typeof updated === "string") wellness.steps_as_of = updated;
  const yDate = shiftDate(today, -1);
  const ySteps = read.steps(days.find((d) => d?.id === yDate));
  if (ySteps !== null) wellness.steps_yesterday = { value: ySteps, date: yDate };
  wellness.steps_display = stepsDisplay(now, timeZone);

  // Extra wellness fields: today's record only, and only the ones that have a value.
  for (const f of EXTRA_WELLNESS_FIELDS) if (hasValue(todayRecord?.[f])) wellness[f] = todayRecord[f];

  // Weight: today's, else the most recent weight in the 14 days (already in the snapshot), with its date.
  const wToday = read.weight(todayRecord);
  if (wToday !== null) { wellness.weight = wToday; dates.weight = today; }
  else if (snapshotWellness.weight != null) {
    wellness.weight = snapshotWellness.weight;
    const older = days.slice().reverse().find((d) => d?.weight === snapshotWellness.weight && typeof d?.id === "string");
    if (older) dates.weight = older.id;
  } else wellness.weight = null;

  // Last known readings: newest first, today's record (if it has the value) before the 14-day range.
  const oldest = shiftDate(today, -(LAST_KNOWN_DAYS - 1));
  const newestFirst = [
    { ...(todayRecord && typeof todayRecord === "object" ? todayRecord : {}), id: today },
    ...days.slice().reverse().filter((d) => typeof d?.id === "string" && d.id !== today && d.id >= oldest && d.id <= today),
  ];
  const last_known: Record<string, { value: number; date: string }> = {};
  for (const name of overnight) {
    for (const rec of newestFirst) {
      const v = read[name](rec);
      if (v !== null) { last_known[name] = { value: v, date: rec.id }; break; }
    }
  }
  return { wellness, wellness_dates: dates, wellness_last_known: last_known };
}

// The wellness fields the snapshot asks intervals.icu for. They cover everything read from the 60-day range:
// today's record and the 14-day window (snapshot, wellnessWithFallback, sync freshness: `updated`), the extra readings and
// their availability report (EXTRA_WELLNESS_FIELDS), and the readiness flags (hrv, resting HR, sleep, ctl, atl).
// A test runs the snapshot on records that log every field read, so a new read that is not listed here fails there.
export const SNAPSHOT_WELLNESS_FIELDS: readonly string[] = [
  "id", "updated", "weight", "restingHR", "steps", "sleepSecs", "ctl", "atl", "rampRate", ...HRV_FIELDS, ...EXTRA_WELLNESS_FIELDS,
];

// The activity fields the snapshot asks for: the mapped summary, duplicate detection, sync freshness and settings.
// A function (not a constant) because settings.ts and this file import each other.
export const snapshotActivityFields = (): readonly string[] =>
  [...new Set([...MAP_ACTIVITY_FIELDS, ...DUPLICATE_FIELDS, ...SYNC_FIELDS.activity, ...SETTINGS_ACTIVITY_FIELDS])];

// Everything the snapshot needs, in one fetch: the basic snapshot (`snapshot`), the raw sorted
// activities (for MCP tool extras like start time), the sync freshness and the raw 60-day wellness records.
// Two requests: the 60 days of wellness (today's record and the 14-day window are cut out of it) and 14 days of activities.
export async function buildSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(env, now);

  const [records, acts] = await Promise.all([
    getWellnessRange(env, shiftDate(today, -(BASELINE_DAYS - 1)), today, fetchFn, SNAPSHOT_WELLNESS_FIELDS),
    getActivities(env, ago14, today, fetchFn, snapshotActivityFields()),
  ]);

  const wellnessRecords: any[] = Array.isArray(records) ? records : [];
  // The records are keyed by day (id = YYYY-MM-DD). A day with no record counts as empty, like a 404 on the single-day call.
  const w: any = wellnessRecords.find((d) => d?.id === today) ?? {};
  const wellnessDays: any[] = wellnessRecords.filter((d) => typeof d?.id === "string" && d.id >= ago14);
  // Fitness (ctl/atl/rampRate) comes from the last day that has a ctl value (null or missing both skip).
  const latestFitness = wellnessDays.filter((d) => d.ctl != null).slice(-1)[0] ?? null;
  // If today has no weight, fall back to the most recent weight in the 14 days.
  const recentWeight = wellnessDays.slice().reverse().find((d) => d.weight != null)?.weight ?? null;
  // HRV: first field that has a value, in the shared HRV_FIELDS order.
  const hrv = HRV_FIELDS.map((f) => w?.[f]).find((v) => v != null) ?? null;

  const rawActivities = Array.isArray(acts) ? sortNewestFirst(acts) : [];
  const snapshot = {
    date: today,
    wellness: {
      weight: w?.weight ?? recentWeight,
      restingHR: w?.restingHR ?? null,
      hrv,
      steps: w?.steps ?? null,
      sleepSecs: w?.sleepSecs ?? null,
    },
    fitness: {
      ctl: latestFitness?.ctl ?? null,
      atl: latestFitness?.atl ?? null,
      rampRate: latestFitness?.rampRate ?? null,
    },
    recentActivities: rawActivities.map(mapActivity),
  };
  // wellnessDays already includes today's record (same range), so it is the whole wellness input.
  const sync = syncFreshness(rawActivities, wellnessDays);
  return { snapshot, rawActivities, sync, wellnessToday: w, wellnessDays, wellnessRecords: records };
}

// The basic snapshot: today's wellness, latest fitness numbers, and the last 14 days of activities
// (recentActivities is sorted newest first).
export async function getSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  return (await buildSnapshot(env, now, fetchFn)).snapshot;
}
