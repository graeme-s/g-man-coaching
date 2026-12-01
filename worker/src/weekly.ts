// get_weekly_summary (issue #24): sessions, hours, load and time in zone for each ISO week (Monday-Sunday,
// athlete's timezone). Read-only: ONE getActivities call for the whole range, no KV, nothing stored.
// Flagged duplicates (src/duplicates.ts) are left out of everything.
import { type FetchFn, type IntervalsEnv, getActivities, localDate, shiftDate, todayFor, DEFAULT_TIMEZONE } from "./intervals";
import { splitDuplicates, hasPower } from "./duplicates";

export const DEFAULT_WEEKS = 8;
export const MAX_WEEKS = 26;
export const DEFAULT_TARGET = 5;
// A strength session counts towards the target from this length (moving or elapsed time), in seconds.
export const MIN_STRENGTH_SECS = 15 * 60;

// ---------------------------------------------------------------------------------------------
// FIELDS USED. CONFIRMED = checked by the coach against real records (30 Nov 2026).
// ---------------------------------------------------------------------------------------------
export const WEEKLY_FIELDS = {
  // CONFIRMED: `type`, `start_date_local` (already local), `moving_time`, `elapsed_time` (seconds),
  // `icu_training_load`, `stream_types`, `icu_zone_times`, `icu_hr_zone_times`.
  // Ride types: Ride, VirtualRide and any other type ending in "Ride" (GravelRide, MountainBikeRide, EBikeRide).
  ride: /Ride$/,
  // Run types: Run (parkrun too), VirtualRun, TrailRun.
  run: /^(Run|VirtualRun|TrailRun)$/,
  // CONFIRMED (real data, 1 Dec 2026): strength sessions (Apple Fitness+ weight training) arrive as type "WeightTraining".
  strength: "WeightTraining",
  // Distance in metres. ASSUMPTION (as get_activity): icu_distance, else distance.
  distance: ["icu_distance", "distance"],
  // Indoor ride = the ride has real power (a `watts` stream, or device_watts true), using hasPower() from duplicates.ts.
  // CONFIRMED by the coach: the athlete has NO outdoor power meter, and Zwift rides also carry a (virtual) latlng
  // stream, so GPS can't tell indoor from outdoor. NEVER `type` or `trainer`.
  // Power zone time: icu_zone_times = [{ id: "Z1", secs }, ...]. Ids that are not Z1..Z7 (e.g. "SS") are ignored.
  // CONFIRMED (real data, 1 Dec 2026): ids are "Z1".."Z7" plus "SS" (sweet spot); a plain number also works.
  powerZones: "icu_zone_times",
  // HR zone time: icu_hr_zone_times = seconds per zone, zone 1 first.
  hrZones: "icu_hr_zone_times",
} as const;

type Sport = "ride" | "run" | "strength";

// Which sport an activity type is, or undefined when it is not a counted type (walks, hikes, swims...).
function sportOf(type: unknown): Sport | undefined {
  if (typeof type !== "string") return undefined;
  if (WEEKLY_FIELDS.ride.test(type)) return "ride";
  if (WEEKLY_FIELDS.run.test(type)) return "run";
  if (type === WEEKLY_FIELDS.strength) return "strength";
  return undefined;
}

const secsOf = (a: any) => Math.max(Number(a?.moving_time) || 0, Number(a?.elapsed_time) || 0);

// Local date (YYYY-MM-DD) of an activity: start_date_local is already local; otherwise convert the UTC start.
export function activityDate(a: any, timeZone: string): string | undefined {
  const local = a?.start_date_local;
  if (typeof local === "string" && /^\d{4}-\d{2}-\d{2}/.test(local)) return local.slice(0, 10);
  const utc = a?.start_date;
  if (typeof utc !== "string") return undefined;
  const d = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(utc) ? utc : utc + "Z");
  return Number.isNaN(d.getTime()) ? undefined : localDate(d, timeZone);
}

// Monday of the ISO week that holds a YYYY-MM-DD date.
export function weekStartOf(date: string): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return shiftDate(date, -((dow + 6) % 7));
}

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;
const add = (arr: number[], i: number, v: number) => { while (arr.length <= i) arr.push(0); arr[i] += v; };

interface Totals { secs: number; metres: number; load: number }
const emptyTotals = (): Totals => ({ secs: 0, metres: 0, load: 0 });
const sportOut = (t: Totals) => ({ hours: round(t.secs / 3600, 2), distance_km: round(t.metres / 1000, 1), load: round(t.load, 1) });

interface WeekAcc {
  week_start: string;
  counts: Record<string, number>;
  sessions: number;
  strengthCount: number;
  sports: Record<Sport, Totals>;
  power: number[];
  hr: number[];
}
const newWeek = (week_start: string): WeekAcc => ({
  week_start, counts: {}, sessions: 0, strengthCount: 0,
  sports: { ride: emptyTotals(), run: emptyTotals(), strength: emptyTotals() },
  power: [], hr: [],
});

// Pure part: activities in, weeks out (oldest first, every week present even when empty).
export function buildWeeks(activities: any[], firstWeek: string, lastWeek: string, timeZone: string, target: number, today: string) {
  const weeks = new Map<string, WeekAcc>();
  for (let w = firstWeek; w <= lastWeek; w = shiftDate(w, 7)) weeks.set(w, newWeek(w));
  const { kept } = splitDuplicates(activities);

  for (const a of kept) {
    const date = activityDate(a, timeZone);
    const week = date && weeks.get(weekStartOf(date));
    if (!week) continue;
    const type = typeof a.type === "string" && a.type ? a.type : "Unknown";
    week.counts[type] = (week.counts[type] ?? 0) + 1;

    const sport = sportOf(a.type);
    // Walks, hikes and other types are listed in counts_by_type only. A strength session under 15 min is not a session.
    if (!sport || (sport === "strength" && secsOf(a) < MIN_STRENGTH_SECS)) continue;
    week.sessions++;
    if (sport === "strength") week.strengthCount++;
    const t = week.sports[sport];
    t.secs += Number(a.moving_time) > 0 ? Number(a.moving_time) : Number(a.elapsed_time) || 0;
    t.metres += Number(WEEKLY_FIELDS.distance.map((f) => a[f]).find((v) => typeof v === "number")) || 0;
    t.load += typeof a.icu_training_load === "number" ? a.icu_training_load : 0;

    // Time in zone: power zones for indoor rides, HR zones for outdoor rides and runs.
    if (sport === "strength") continue;
    // A ride with real power is indoor (no outdoor power meter) and uses power zones; everything else uses HR zones.
    if (sport === "ride" && hasPower(a)) {
      const zones = a[WEEKLY_FIELDS.powerZones];
      if (Array.isArray(zones)) {
        for (const z of zones) {
          const n = typeof z?.id === "number" ? z.id : /^Z(\d+)$/.exec(String(z?.id))?.[1];
          if (n !== undefined && Number(n) >= 1 && typeof z?.secs === "number") add(week.power, Number(n) - 1, z.secs);
        }
      }
    } else {
      const zones = a[WEEKLY_FIELDS.hrZones];
      if (Array.isArray(zones)) zones.forEach((s: unknown, i: number) => typeof s === "number" && add(week.hr, i, s));
    }
  }

  const list = [...weeks.values()].map((w) => ({
    week_start: w.week_start,
    in_progress: w.week_start === weekStartOf(today),
    sessions: w.sessions,
    target,
    hit: w.sessions >= target,
    counts_by_type: w.counts,
    by_sport: { ride: sportOut(w.sports.ride), run: sportOut(w.sports.run), strength: sportOut(w.sports.strength) },
    strength_sessions: w.strengthCount,
    time_in_zone: { power_secs: w.power.map((s) => round(s, 0)), hr_secs: w.hr.map((s) => round(s, 0)) },
  }));
  return list;
}

// Streak: completed weeks that hit the target, counted back from the most recent one without a miss.
// The in-progress week adds 1 only once it has hit; if it has not, it neither adds nor breaks the streak.
export function streakOf(weeks: { in_progress: boolean; hit: boolean }[]): number {
  let streak = 0;
  for (let i = weeks.length - 1; i >= 0; i--) {
    const w = weeks[i];
    if (w.in_progress) { if (w.hit) streak++; continue; }
    if (!w.hit) break;
    streak++;
  }
  return streak;
}

export async function getWeeklySummary(
  env: IntervalsEnv, args: { weeks?: number; target?: number }, now: Date, fetchFn?: FetchFn,
) {
  const weeks = Math.min(Math.max(Math.floor(args.weeks ?? DEFAULT_WEEKS), 1), MAX_WEEKS);
  const target = args.target ?? DEFAULT_TARGET;
  const timeZone = env.TIMEZONE || DEFAULT_TIMEZONE;
  const today = todayFor(env, now);
  const lastWeek = weekStartOf(today);
  const firstWeek = shiftDate(lastWeek, -7 * (weeks - 1));
  // ONE call for the whole range. One extra day each side: the API dates are not necessarily London dates,
  // and activities are placed in weeks by their own local start date below.
  const data = await getActivities(env, shiftDate(firstWeek, -1), shiftDate(lastWeek, 7), fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  const list = buildWeeks(data, firstWeek, lastWeek, timeZone, target, today);
  const current = list[list.length - 1];
  return {
    weeks: list,
    target,
    current_streak: streakOf(list),
    this_week: { sessions: current.sessions, target, remaining: Math.max(0, target - current.sessions) },
  };
}
