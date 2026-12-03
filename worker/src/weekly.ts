// get_weekly_summary (issue #24): sessions, hours, load and time in zone for each ISO week (Monday-Sunday,
// athlete's timezone). Read-only: ONE getActivities call for the whole range, no KV, nothing stored.
// Flagged duplicates (src/duplicates.ts) are left out of everything.
import { type FetchFn, type IntervalsEnv, getActivities, localDate, shiftDate, todayFor, weekStartOf, timezoneOf } from "./intervals";
import { DUPLICATE_FIELDS, splitDuplicates, hasPower } from "./duplicates";
import { currentWeek, dayOf, listWeekPlanEvents, ownedPlanEvents, type PlanWeek } from "./planweek";
import { roundTo } from "./util";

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
  // Distance in metres (as get_activity): icu_distance, else distance. Both names CONFIRMED by the spec.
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

// What the weekly summary asks intervals.icu for: everything WEEKLY_FIELDS names, the fields read directly in buildWeeks,
// buildPlanned and activityDate, and what duplicate detection reads.
export const WEEKLY_ACTIVITY_FIELDS: readonly string[] = [...new Set([
  ...DUPLICATE_FIELDS, "type", "moving_time", "elapsed_time", "icu_training_load",
  ...WEEKLY_FIELDS.distance, WEEKLY_FIELDS.powerZones, WEEKLY_FIELDS.hrZones,
])];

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

// Monday of the ISO week that holds a date (the helper lives in intervals.ts; re-exported for the existing imports).
export { weekStartOf };

const add = (arr: number[], i: number, v: number) => { while (arr.length <= i) arr.push(0); arr[i] += v; };

interface Totals { secs: number; metres: number; load: number }
const emptyTotals = (): Totals => ({ secs: 0, metres: 0, load: 0 });
const sportOut = (t: Totals) => ({ hours: roundTo(t.secs / 3600, 2), distance_km: roundTo(t.metres / 1000, 1), load: roundTo(t.load, 1) });

interface WeekAcc {
  week_start: string;
  counts: Record<string, number>;
  sessions: number;
  totalLoad: number; // every non-duplicate activity, walks included
  strengthCount: number;
  sports: Record<Sport, Totals>;
  power: number[];
  hr: number[];
}
const newWeek = (week_start: string): WeekAcc => ({
  week_start, counts: {}, sessions: 0, totalLoad: 0, strengthCount: 0,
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
    week.totalLoad += typeof a.icu_training_load === "number" ? a.icu_training_load : 0; // walks feed CTL/ATL too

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
    total_load: Math.round(w.totalLoad),
    time_in_zone: { power_secs: w.power.map((s) => roundTo(s, 0)), hr_secs: w.hr.map((s) => roundTo(s, 0)) },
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

// ---------------------------------------------------------------------------------------------
// PLANNED VS DONE (issue #56), current week only. The planned sessions are the calendar events this connector wrote
// (external_id starts "gman-<this ISO week>-" AND tag "g-man"; Intervals' own uid is ignored; WORKOUT = anchor, NOTE = bonus). One extra read of the calendar.
// MATCHING RULE (deliberately simple): a planned session is DONE when an activity (duplicates left out) happened on the SAME
// DAY in the SAME SPORT FAMILY: any ride type (Ride, VirtualRide...) matches a planned Ride or VirtualRide; Run matches Run;
// WeightTraining matches WeightTraining (15 minutes or more, as for the session count). One activity satisfies one planned
// session only, anchors first. A planned session with no sport (a bonus note without a type) has done: null (cannot tell).
// Not compared: duration, intensity, whether the workout was followed.
// FIELDS (OpenAPI Event; external_id and tags CONFIRMED live 2 Dec 2026 on calendar events): external_id, uid, tags, category, type, start_date_local, name, id.
// ---------------------------------------------------------------------------------------------
const familyOf = (type: unknown): string | undefined => (typeof type === "string" && type ? sportOf(type) ?? type.toLowerCase() : undefined);

export function buildPlanned(events: any[], activities: any[], week: PlanWeek, timeZone: string) {
  const free = activities
    .filter((a) => !(sportOf(a.type) === "strength" && secsOf(a) < MIN_STRENGTH_SECS))
    .map((a) => ({ a, date: activityDate(a, timeZone), family: familyOf(a.type) }))
    .filter((x) => x.date && x.date >= week.monday && x.date <= week.sunday);
  const planned = ownedPlanEvents(events)
    .filter((e) => e.category === "WORKOUT" || e.category === "NOTE")
    .map((e) => ({ e, date: String(e.start_date_local).slice(0, 10), anchor: e.category === "WORKOUT" }))
    .sort((x, y) => Number(y.anchor) - Number(x.anchor) || x.date.localeCompare(y.date)); // anchors claim activities first
  const sessions = planned.map(({ e, date, anchor }) => {
    const family = familyOf(e.type);
    let done: boolean | null = null;
    let matched: any;
    if (family) {
      const at = free.findIndex((x) => x.date === date && x.family === family);
      done = at >= 0;
      if (at >= 0) matched = free.splice(at, 1)[0].a;
    }
    return {
      key: e.external_id as string, uid: e.uid as string | undefined, date, day: dayOf(date), kind: anchor ? "anchor" : "bonus", name: e.name as string | undefined, type: e.type as string | undefined, done,
      ...(matched ? { matched_activity: { id: matched.id, name: matched.name, type: matched.type } } : {}),
    };
  }).sort((x, y) => x.date.localeCompare(y.date) || x.key.localeCompare(y.key));
  const anchors = sessions.filter((x) => x.kind === "anchor");
  return {
    week: week.label, anchors_planned: anchors.length, anchors_done: anchors.filter((x) => x.done === true).length,
    bonus_planned: sessions.length - anchors.length, bonus_done: sessions.filter((x) => x.kind === "bonus" && x.done === true).length,
    sessions,
  };
}

export async function getWeeklySummary(
  env: IntervalsEnv, args: { weeks?: number; target?: number }, now: Date, fetchFn?: FetchFn,
) {
  const weeks = Math.min(Math.max(Math.floor(args.weeks ?? DEFAULT_WEEKS), 1), MAX_WEEKS);
  const target = args.target ?? DEFAULT_TARGET;
  const timeZone = timezoneOf(env);
  const today = todayFor(env, now);
  const lastWeek = weekStartOf(today);
  const firstWeek = shiftDate(lastWeek, -7 * (weeks - 1));
  // ONE call for the whole range. One extra day each side: the API dates are not necessarily London dates,
  // and activities are placed in weeks by their own local start date below.
  // The planned sessions of this week are read alongside (additive; a failure only sets planned_unavailable).
  const week = currentWeek(env, now);
  const [data, plannedEvents] = await Promise.all([
    getActivities(env, shiftDate(firstWeek, -1), shiftDate(lastWeek, 7), fetchFn, WEEKLY_ACTIVITY_FIELDS),
    listWeekPlanEvents(env, week, fetchFn).catch(() => undefined),
  ]);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  const list = buildWeeks(data, firstWeek, lastWeek, timeZone, target, today);
  const current = list[list.length - 1];
  let planned: ReturnType<typeof buildPlanned> | undefined;
  if (plannedEvents) {
    try { planned = buildPlanned(plannedEvents, splitDuplicates(data).kept, week, timeZone); } catch { planned = undefined; }
  }
  return {
    weeks: list,
    target,
    current_streak: streakOf(list),
    this_week: { sessions: current.sessions, target, remaining: Math.max(0, target - current.sessions) },
    ...(planned ? { planned, anchors_planned: planned.anchors_planned, anchors_done: planned.anchors_done } : { planned_unavailable: true as const }),
  };
}
