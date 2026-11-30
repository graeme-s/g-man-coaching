// Builds the data the page (and later Claude) reads. Ported exactly from legacy/valtown/bigg.ts.
import {
  type FetchFn,
  type IntervalsEnv,
  getActivities,
  getWellnessDay,
  getWellnessRange,
  isoDate,
} from "./intervals";

const DAY_MS = 24 * 60 * 60 * 1000;

// Today's date and the date 14 days ago, as YYYY-MM-DD.
function window14(now: Date) {
  return { today: isoDate(now), ago14: isoDate(new Date(now.getTime() - 14 * DAY_MS)) };
}

// Rename intervals.icu activity fields to the names the page uses.
// Shared by the snapshot and the MCP list_activities tool, so both show the same fields.
export function mapActivity(a: any) {
  return {
    date: a.start_date_local?.split("T")[0],
    name: a.name,
    type: a.type,
    movingTimeSecs: a.moving_time,
    distanceMetres: a.icu_distance,
    avgHR: a.average_heartrate,
    hrLoad: a.hr_load,
    eftp: a.icu_rolling_ftp,
    calories: a.calories,
    elevationGain: a.total_elevation_gain,
    hrZoneTimes: a.icu_hr_zone_times,
  };
}

// ?mode=snapshot: today's wellness, latest fitness numbers, and the last 14 days of activities.
export async function getSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(now);

  // Three requests at once: today's wellness, 14 days of wellness, 14 days of activities.
  const [w, fd, acts] = await Promise.all([
    getWellnessDay(env, today, fetchFn),
    getWellnessRange(env, ago14, today, fetchFn),
    getActivities(env, ago14, today, fetchFn),
  ]);

  const wellnessDays: any[] = Array.isArray(fd) ? fd : [];
  // Fitness (ctl/atl/rampRate) comes from the last day that has a ctl value.
  const latestFitness = wellnessDays.filter((d) => d.ctl !== null).slice(-1)[0] ?? null;
  // If today has no weight, fall back to the most recent weight in the 14 days.
  const recentWeight = wellnessDays.slice().reverse().find((d) => d.weight != null)?.weight ?? null;

  return {
    date: today,
    wellness: {
      weight: w.weight ?? recentWeight,
      restingHR: w.restingHR,
      hrv: w.hrv4TrainingHRV ?? w.hrvSDNN,
      steps: w.steps,
      sleepSecs: w.sleepSecs,
    },
    fitness: {
      ctl: latestFitness?.ctl ?? null,
      atl: latestFitness?.atl ?? null,
      rampRate: latestFitness?.rampRate ?? null,
    },
    recentActivities: Array.isArray(acts) ? acts.map(mapActivity) : [],
  };
}

// ?mode=latest: the first activity in the 14-day list, as the raw intervals.icu object.
// (If the response is not a list, it is passed through unchanged, as in the val.
// With no activities this is undefined.)
export async function getLatest(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(now);
  const data = await getActivities(env, ago14, today, fetchFn);
  return Array.isArray(data) ? data[0] : data;
}
