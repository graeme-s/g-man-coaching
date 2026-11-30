// Builds the data the page (and Claude's MCP tools) read.
// Originally ported exactly from legacy/valtown/bigg.ts; it now deliberately differs where issue #14
// fixed bugs: newest-first ordering, HRV field order, error checking, nulls for missing fields,
// the athlete's timezone for dates, and a safer latestFitness check.
import {
  HRV_FIELDS,
  type FetchFn,
  type IntervalsEnv,
  getActivities,
  getWellnessDay,
  getWellnessRange,
  shiftDate,
  todayFor,
} from "./intervals";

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

// Rename intervals.icu activity fields to the names the page uses. Missing fields become null.
// Shared by the snapshot and the MCP list_activities tool, so both show the same fields.
export function mapActivity(a: any) {
  return {
    date: a.start_date_local?.split("T")[0] ?? null,
    name: a.name ?? null,
    type: a.type ?? null,
    movingTimeSecs: a.moving_time ?? null,
    distanceMetres: a.icu_distance ?? null,
    avgHR: a.average_heartrate ?? null,
    hrLoad: a.hr_load ?? null,
    eftp: a.icu_rolling_ftp ?? null,
    calories: a.calories ?? null,
    elevationGain: a.total_elevation_gain ?? null,
    hrZoneTimes: a.icu_hr_zone_times ?? null,
  };
}

// ?mode=snapshot: today's wellness, latest fitness numbers, and the last 14 days of activities
// (recentActivities is sorted newest first).
export async function getSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(env, now);

  // Three requests at once: today's wellness, 14 days of wellness, 14 days of activities.
  const [w, fd, acts] = await Promise.all([
    getWellnessDay(env, today, fetchFn),
    getWellnessRange(env, ago14, today, fetchFn),
    getActivities(env, ago14, today, fetchFn),
  ]);

  const wellnessDays: any[] = Array.isArray(fd) ? fd : [];
  // Fitness (ctl/atl/rampRate) comes from the last day that has a ctl value (null or missing both skip).
  const latestFitness = wellnessDays.filter((d) => d.ctl != null).slice(-1)[0] ?? null;
  // If today has no weight, fall back to the most recent weight in the 14 days.
  const recentWeight = wellnessDays.slice().reverse().find((d) => d.weight != null)?.weight ?? null;
  // HRV: first field that has a value, in the shared HRV_FIELDS order.
  const hrv = HRV_FIELDS.map((f) => w?.[f]).find((v) => v != null) ?? null;

  return {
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
    recentActivities: Array.isArray(acts) ? sortNewestFirst(acts).map(mapActivity) : [],
  };
}

// ?mode=latest: the newest activity in the 14-day list (greatest start time, whatever order
// intervals.icu returns them in), as the raw intervals.icu object. undefined if there are none.
export async function getLatest(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(env, now);
  const data = await getActivities(env, ago14, today, fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  return sortNewestFirst(data)[0];
}
