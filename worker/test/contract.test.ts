// CONTRACT TESTS (issue #44). The dashboard and Claude's tool descriptions rely on these fields.
// Each tool has ONE list below: "path: type". If a field disappears or changes type, CI fails.
//
// Rules for changing tool output (also in worker/README.md):
//   * Adding a field is always fine (add it to the list too, if the dashboard will use it).
//   * Removing or renaming a field, or changing its type, needs a deliberate edit of the list
//     here AND a matching change to the dashboard. Never do it by accident.
//
// Path syntax:  a.b = nested field;  a[].b = field b of EVERY item of array a (arrays must not be empty).
// Types: number, string, boolean, array, object.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  activityOutput, activityTool, aerobicOutput, aerobicTool, calendarOutput, hrCurveOutput, hrCurveTool, runPaceOutput, runPaceTool, similarEffortsOutput, similarEffortsTool,
  calendarTool, listActivitiesTool, listOutput, powerCurveOutput, powerCurveTool, snapshotOutput, snapshotTool, toolDescriptions, trendsOutput, trendsTool,
  weeklyOutput, weeklyTool, windowOutput, windowTool,
} from "../src/tools";
import { addCalendarEventTool } from "../src/calendarwrite";
import { addActivityNoteTool, setActivityFeedbackTool } from "../src/notewrite";
import { removePlannedSessionTool, updatePlannedSessionTool, writeWeekPlanTool } from "../src/planwrite";
import { setWellnessNotesTool } from "../src/wellnesswrite";
import { registerWriteTools, undoLastWriteTool, updateThresholdTool } from "../src/writetools";
import { writeOutput } from "../src/writeoutput";
import { liveCalendar } from "./liveCalendar";
import { fakeUndoLog } from "./fakeUndoLog";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T14:00:00Z"); // Monday afternoon, GMT

// ---------------------------------------------------------------------------------------------
// THE PINNED LISTS (one array per tool)
// ---------------------------------------------------------------------------------------------
const ACTIVITY_ROW = [ // one activity in recentActivities (get_snapshot) and activities (list_activities)
  "date: string", "name: string", "type: string", "movingTimeSecs: number", "distanceMetres: number", "avgHR: number",
  "hrLoad: number", "trainingLoad: number", "avgPower: number", "normalisedPower: number", "eftp: number", "calories: number",
  "elevationGain: number", "hrZoneTimes: array", "startLocal: string", "id: string", "is_race: boolean",
  "can_edit_feedback: boolean", // added by #63 (source is a string only when the record has one, so it is not pinned here)
];

const TRENDS_METRIC = ["series: array", "current: number", "avg7: number", "change7d: number", "change28d: number", "direction: string"];

const PINNED: Record<string, string[]> = {
  get_snapshot: [
    "as_of: string", "date: string",
    "fitness.ctl: number", "fitness.atl: number", "fitness.rampRate: number",
    "readiness.status: string", "readiness.summary: string", "readiness.flags: object",
    "readiness.flags.hrv_low: boolean", "readiness.flags.rhr_up: boolean", "readiness.flags.short_sleep: boolean", "readiness.flags.form_high_risk: boolean",
    "readiness.unknown_flags: number", "readiness.pending_flags: number",
    "readiness.hrv: object", "readiness.hrv.mean: number", "readiness.hrv.today: number", "readiness.hrv.status: string",
    "readiness.restingHR: object", "readiness.restingHR.mean: number", "readiness.restingHR.today: number", "readiness.restingHR.status: string",
    "readiness.sleep: object", "readiness.sleep.status: string", "readiness.sleep.last_night_hours: number", "readiness.sleep.recorded_last_night: boolean",
    "readiness.form: object", "readiness.form.value: number", "readiness.form.zone: string", "readiness.form.mode: string",
    "readiness.form.bands: array", "readiness.form.bands[].zone: string", // from / to are left out at the open ends, and pins cannot be optional, so they are not pinned
    "readiness.flags_total: number", "readiness.thresholds: object", "readiness.thresholds.rhr_up_bpm: number", "readiness.thresholds.rhr_up_days: number",
    "readiness.thresholds.short_sleep_hours: number", "readiness.thresholds.form_high_risk_below: number",
    "readiness.thresholds.pending_until: string", "readiness.thresholds.pending_until_text: string", "timezone: string",
    "wellness.weight: number", "wellness.hrv: number", "wellness.restingHR: number", "wellness.sleepSecs: number", "wellness.steps: number",
    "wellness.steps_yesterday.value: number", "wellness.steps_yesterday.date: string", "wellness.steps_display: string",
    "wellness_dates: object", "wellness_last_known: object",
    "wellness_fields_available: object", "wellness_fields_available.days_with_data: object", "wellness_fields_available.days_with_data.mood: number",
    ...ACTIVITY_ROW.map((f) => `recentActivities[].${f}`),
    "possible_duplicates: array", "duplicate_load_7d: number",
    "settings: object", "settings.weight: number", "settings.sports: object", "settings.missing_sports: array",
    "settings.sports.VirtualRide.ftp: number", "settings.sports.VirtualRide.max_hr: number", "settings.sports.VirtualRide.hr_zones: array",
    "settings.sports.VirtualRide.power_zones: array", "settings.sports.VirtualRide.source_activity: object",
    "last_activity_sync: string", "last_wellness_sync: string", "sync_source: object", "sync_source.activity: string", "sync_source.wellness: string",
  ],

  get_calendar: [
    "as_of: string", "from: string", "to: string", "count: number", "events: array",
    "events[].category: string", "events[].start_date_local: string", "events[].name: string", "events[].uid: string",
    "events[].external_id: string", "events[].tags: array", "events[].gman_owned: boolean",
  ],

  list_activities: [
    "as_of: string", "days: number", "from: string", "to: string", "count: number", "duplicates_excluded: number",
    ...ACTIVITY_ROW.map((f) => `activities[].${f}`),
  ],

  get_trends: [
    "as_of: string", "days: number", "from: string", "to: string", "metrics: object",
    ...["weight", "hrv", "restingHR", "sleepSecs", "ctl", "atl", "form", "form_pct", "ramp", "steps"].flatMap((m) => TRENDS_METRIC.map((f) => `metrics.${m}.${f}`)),
    "metrics.weight.rolling7: array", "metrics.weight.change28d_basis: object", "metrics.weight.change28d_basis.now_n: number",
    "metrics.form.zone: string", "metrics.form_pct.zone: string",
    "metrics.eftp.series: array", "metrics.eftp.current: number", "metrics.eftp.source: string",
    "metrics.weight.series[].date: string",
  ],

  get_weekly_summary: [
    "as_of: string", "target: number", "current_streak: number",
    "this_week.sessions: number", "this_week.target: number", "this_week.remaining: number",
    "weeks[].week_start: string", "weeks[].in_progress: boolean", "weeks[].sessions: number", "weeks[].target: number", "weeks[].hit: boolean",
    "weeks[].strength_sessions: number", "weeks[].total_load: number",
    "planned: object", "planned.week: string", "planned.anchors_planned: number", "planned.anchors_done: number", "anchors_planned: number", "anchors_done: number", // added by #56
    ...["ride", "run", "strength"].flatMap((s) => ["hours", "distance_km", "load"].map((f) => `weeks[].by_sport.${s}.${f}: number`)),
  ],
  // Only on a week that has a session (checked on the week of the fixture ride, not on every week).
  get_weekly_summary_busy_week: [
    "counts_by_type: object", "counts_by_type.VirtualRide: number", "time_in_zone: object", "time_in_zone.power_secs: array",
  ],

  get_power_curve: [
    "as_of: string", "durations_secs: array", "source: string", "rides_considered: number",
    "windows[].days: number", "windows[].from: string", "windows[].to: string", "windows[].bests: array",
    "windows[].bests[].secs: number", "windows[].bests[].watts: number", "windows[].bests[].date: string", "windows[].bests[].activity_id: string",
  ],

  get_hr_curve: [ // new in #58
    "as_of: string", "type: string", "durations_secs: array", "windows[].days: number", "windows[].from: string", "windows[].to: string",
    "windows[].bests: array", "windows[].bests[].secs: number", "windows[].bests[].bpm: number",
    "windows[].bests[].date: string", "windows[].bests[].activity_id: string",
  ],

  get_run_pace: [ // new in #60
    "as_of: string", "type: string", "windows[].days: number", "windows[].from: string", "windows[].to: string", "windows[].bests: array",
    "windows[].bests[].distance_m: number", "windows[].bests[].label: string", "windows[].bests[].time_secs: number", "windows[].bests[].time: string",
    "windows[].bests[].pace: string", "windows[].bests[].pace_secs_per_km: number", "windows[].bests[].date: string", "windows[].bests[].activity_id: string",
    "efforts_5k: array", "efforts_5k[].time_secs: number", "efforts_5k[].time: string", "efforts_5k[].pace: string", "efforts_5k[].date: string", "efforts_5k[].activity_id: string",
    "threshold_pace.raw: number", "threshold_pace.pace: string", "threshold_pace.pace_units: string", "threshold_pace.note: string",
  ],

  find_similar_efforts: [ // new in #59
    "as_of: string", "query.min_minutes: number", "query.max_minutes: number", "query.min_pct_ftp: number", "query.max_pct_ftp: number", "query.limit: number",
    "efforts: array", "efforts[].id: string", "efforts[].date: string", "efforts[].name: string", "efforts[].type: string", "efforts[].ftp: number",
    "efforts[].intervals: array", "efforts[].intervals[].duration_secs: number", "efforts[].intervals[].avg_watts: number",
    "efforts[].intervals[].intensity_pct: number", "efforts[].intervals[].avg_hr: number",
    // additive, live-feedback change (2 Dec): best matching interval per row
    "query.type: string", "query.detail_limit: number",
    "efforts[].best_interval: object", "efforts[].best_interval.label: string", "efforts[].best_interval.start_secs: number",
    "efforts[].best_interval.duration_secs: number", "efforts[].best_interval.avg_watts: number", "efforts[].best_interval.intensity_pct: number",
    "efforts[].best_interval.avg_hr: number", "efforts[].best_interval.np: number",
    // additive, 3 Dec: where best_interval came from (detected_interval | best_effort)
    "efforts[].best_interval.source: string", // outside_intensity_range appears only on best_effort rows (pinned in intervalsearch.test.ts)
  ],

  get_aerobic_efficiency: [ // new in #51
    "as_of: string", "window_days: number", "min_minutes: number", "current_window.from: string", "current_window.to: string",
    "previous_window.from: string", "previous_window.to: string", "buckets: array",
    "buckets[].watts: number", "buckets[].current.bpm: number", "buckets[].current.minutes: number",
    "buckets[].previous.bpm: number", "buckets[].change_bpm: number", "buckets[].direction: string",
  ],

  get_activity: [ // detail "summary" (the default)
    "as_of: string", "detail: string", "activity: object",
    "activity.id: string", "activity.name: string", "activity.type: string", "activity.start_local: string", "activity.source: string", "activity.can_edit_feedback: boolean",
    "activity.moving_time_secs: number", "activity.distance_metres: number", "activity.elevation_metres: number",
    "activity.avg_power_w: number", "activity.normalised_power_w: number", "activity.intensity_factor_pct: number", "activity.variability_index: number",
    "activity.training_load: number", "activity.power_load: number", "activity.hr_load: number", "activity.eftp_w: number",
    "activity.avg_hr: number", "activity.max_hr: number", "activity.avg_cadence: number", "activity.decoupling_pct: number",
    "activity.power_zone_times: array", "activity.hr_zone_times_secs: array",
    "activity.is_duplicate: boolean", "activity.is_race: boolean",
    "activity.segments: array", "activity.segments[].name: string", "activity.segments[].start_secs: number",
    "activity.segments[].duration_secs: number", "activity.segments[].avg_watts: number", "activity.segments[].avg_hr: number",
  ],
  get_activity_intervals: [ // get_activity with include_intervals (only ADDS fields to get_activity)
    "activity.intervals: array", "activity.intervals[].label: string", "activity.intervals[].average_watts: number",
    "activity.intervals[].weighted_average_watts: number", "activity.intervals[].average_heartrate: number",
  ],
  get_activity_segment_stats: [ // segment stats via interval-stats (#47, only ADDS fields to get_activity)
    "activity.segments[].stats_source: string", "activity.segments[].wbal_start: number", "activity.segments[].wbal_end: number",
    "activity.segments[].max_watts: number", "activity.segments[].intensity: number", "activity.segments[].average_gradient: number",
  ],
  get_activity_best_efforts: [ // get_activity with best_efforts (only ADDS fields to get_activity)
    "activity.best_efforts: array", "activity.best_efforts[].secs: number", "activity.best_efforts[].watts: number",
    "activity.best_efforts[].start_secs: number", "activity.best_efforts[].avg_hr: number",
  ],
  get_activity_full: [ // detail "full" = the raw intervals.icu record (only the fields we know the dashboard may read)
    "as_of: string", "detail: string", "activity: object",
    "activity.id: string", "activity.name: string", "activity.type: string", "activity.start_date_local: string", "activity.moving_time: number",
    "activity.icu_training_load: number",
  ],

  get_activity_window: [
    "as_of: string", "id: string", "unit: string",
    "start_secs: number", "end_secs: number", "duration_secs: number", "ride_duration_secs: number",
    "start_metres: number", "end_metres: number", "distance_metres: number", "ride_distance_metres: number",
    "avg_power_w: number", "normalised_power_w: number", "avg_hr: number", "max_hr: number",
    "power_hr: number", "first_half_power_hr: number", "second_half_power_hr: number", "decoupling_pct: number",
  ],
  get_activity_window_interval_stats: [ // only ADDS fields to get_activity_window (#46)
    "source: string",
  ],
};

// ---------------------------------------------------------------------------------------------
// FIXTURES (made-up data, no network). One rich activity, 40 days of wellness, one set of streams.
// ---------------------------------------------------------------------------------------------
const range = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));

const ride: any = {
  id: "i100", name: "Race: Stage 3", type: "VirtualRide", source: "ZWIFT", race: false,
  start_date: "2026-11-29T18:00:00Z", start_date_local: "2026-11-29T18:00:00", moving_time: 3600, elapsed_time: 3600,
  icu_distance: 30000, total_elevation_gain: 250, icu_average_watts: 220, icu_weighted_avg_watts: 235,
  icu_intensity: 82.5, icu_variability_index: 1.07, icu_training_load: 70, power_load: 70, hr_load: 65,
  icu_rolling_ftp: 248, average_heartrate: 150, max_heartrate: 180, average_cadence: 90, decoupling: 2.1, calories: 700,
  icu_zone_times: [{ id: "Z1", secs: 600 }, { id: "Z2", secs: 3000 }], icu_hr_zone_times: [100, 200, 300],
  stream_types: ["time", "watts", "latlng", "heartrate"], device_watts: true, has_segments: true,
  icu_power_curve: { secs: [5, 60, 300], watts: [900, 320, 250] },
  icu_ftp: 250, icu_lthr: 170, icu_weight: 80, icu_resting_hr: 50, athlete_max_hr: 190,
  icu_power_zones: [55, 75, 90, 105, 120, 150, 999], icu_hr_zones: [120, 140, 155, 165, 175, 185, 190],
};
const wellnessDays = range(40, (i) => i).map((i) => ({
  id: new Date(NOW.getTime() - (39 - i) * 86400000).toISOString().slice(0, 10),
  weight: 80, hrv: 60, restingHR: 50, sleepSecs: 27000, steps: 5000, ctl: 40, atl: 50, rampRate: 1,
}));
const streams = [
  { type: "time", data: range(600, (i) => i) }, { type: "watts", data: range(600, () => 200) },
  { type: "heartrate", data: range(600, () => 140) }, { type: "distance", data: range(600, (i) => i * 10) },
];
const segments = [{ id: 1, start_index: 10, end_index: 69, name: "The Grade", segment_id: 555 }];

// Fake intervals.icu: answers by URL shape.
const fakeFetch = async (url: string) => {
  const json = (body: unknown) => new Response(JSON.stringify(body));
  if (url.includes("/events?")) return json([{ id: 9, uid: "gman-2026-w49-sat-race", external_id: "gman-2026-w49-sat-race", category: "RACE_A", name: "Big Race", start_date_local: "2026-12-12T00:00:00", tags: ["g-man"] }]);
  if (url.includes("/segments")) return json(segments);
  if (url.includes("/streams")) return json(streams);
  if (url.includes("/wellness/")) return json(wellnessDays[39]);
  if (url.includes("/wellness")) return json(wellnessDays);
  if (url.includes("interval-search")) return json([{ id: "i100", start_date_local: "2026-11-23T07:00:00", name: "FTP test", type: "VirtualRide", icu_ftp: 250, icu_intervals: [{ moving_time: 1200, average_watts: 250, intensity: 100, average_heartrate: 165 }] }]);
  if (url.includes("hr-curves")) return json({ list: [{ secs: [300, 1200, 3600], values: [170, 165, 155], activity_id: ["i100", "i100", "i100"] }, { secs: [300, 1200, 3600], values: [172, 166, 156], activity_id: ["i100", "i100", "i100"] }], activities: { i100: { id: "i100", start_date_local: "2026-11-23T07:00:00" } } });
  if (url.includes("activity-pace-curves")) return json({ distances: [5000], curves: [{ id: "i100", start_date_local: "2026-11-23T07:00:00", secs: [1500] }] });
  if (url.includes("pace-curves")) return json({ list: [{ distance: [1000, 5000, 10000], values: [270, 1500, 3100], activity_id: ["i100", "i100", "i100"] }, { distance: [1000, 5000, 10000], values: [265, 1480, 3050], activity_id: ["i100", "i100", "i100"] }], activities: { i100: { id: "i100", start_date_local: "2026-11-23T07:00:00" } } });
  if (url.includes("sport-settings")) return json([{ types: ["Run"], threshold_pace: 3.4, pace_units: "MINS_KM" }]);
  if (url.includes("power-curves")) return json({ list: [] });
  if (url.includes("power-hr-curve")) return json({ minWatts: 0, maxWatts: 300, bucketSize: 25, bpm: Array(12).fill(140), cadence: Array(12).fill(85), minutes: Array(12).fill(20), lthr: 165, max_hr: 190, ftp: 250 });
  if (url.includes("/activity/")) return json(ride);
  return json([ride]); // the activities list
};

// ---------------------------------------------------------------------------------------------
// THE CHECKER
// ---------------------------------------------------------------------------------------------
const typeOf = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

// Every value a path points at ([] = every array item). Returns [] if the path breaks.
function valuesAt(root: any, path: string): unknown[] {
  let current: unknown[] = [root];
  for (const part of path.split(".")) {
    const each = part.endsWith("[]");
    const key = each ? part.slice(0, -2) : part;
    current = current.flatMap((v: any) => {
      const next = v && typeof v === "object" ? v[key] : undefined;
      if (!each) return [next];
      return Array.isArray(next) && next.length ? next : [undefined]; // an empty array counts as missing
    });
  }
  return current;
}

// Returns a list of problems (empty = contract kept) so one failure shows ALL missing fields.
function problems(output: unknown, pinned: string[]): string[] {
  const out: string[] = [];
  for (const line of pinned) {
    const [path, type] = line.split(": ");
    const found = valuesAt(output, path);
    const bad = found.filter((v) => typeOf(v) !== type);
    if (!found.length || bad.length) out.push(`${path}: expected ${type}, got ${found.length ? [...new Set(bad.map(typeOf))].join("/") : "nothing"}`);
  }
  return out;
}

const expectContract = (output: unknown, pinned: string[]) => expect(problems(output, pinned)).toEqual([]);
const content = (res: any) => {
  expect(res.isError).toBeUndefined();
  return res.structuredContent;
};

// ---------------------------------------------------------------------------------------------
describe("contract: every MCP tool keeps its pinned fields", () => {
  it("pins every registered tool (a new tool needs a list above)", () => {
    const pinned = new Set(Object.keys(PINNED).map((k) => k.replace(/_(busy_week|full|intervals|best_efforts|interval_stats|segment_stats)$/, "")));
    expect([...pinned].sort()).toEqual(Object.keys(toolDescriptions).sort());
  });

  it("get_snapshot", async () => {
    expectContract(content(await snapshotTool(env, fakeFetch, NOW)), PINNED.get_snapshot);
  });

  it("get_calendar", async () => {
    expectContract(content(await calendarTool(env, {}, fakeFetch, NOW)), PINNED.get_calendar);
  });

  it("get_snapshot also gains next_race (additive)", async () => {
    const sc = content(await snapshotTool(env, fakeFetch, NOW));
    expectContract(sc, ["next_race.name: string", "next_race.date: string", "next_race.category: string", "next_race.days_until: number", "days_to_next_race: number"]);
  });

  it("list_activities", async () => {
    expectContract(content(await listActivitiesTool(env, {}, fakeFetch, NOW)), PINNED.list_activities);
  });

  it("get_trends", async () => {
    expectContract(content(await trendsTool(env, {}, fakeFetch, NOW)), PINNED.get_trends);
  });

  it("get_weekly_summary", async () => {
    const sc = content(await weeklyTool(env, {}, fakeFetch, NOW));
    expectContract(sc, PINNED.get_weekly_summary);
    const busy = sc.weeks.find((w: any) => w.week_start === "2026-11-23"); // the week of the fixture ride
    expectContract(busy, PINNED.get_weekly_summary_busy_week);
  });

  it("get_power_curve", async () => {
    expectContract(content(await powerCurveTool(env, {}, fakeFetch, NOW)), PINNED.get_power_curve);
  });

  it("get_hr_curve", async () => {
    expectContract(content(await hrCurveTool(env, {}, fakeFetch, NOW)), PINNED.get_hr_curve);
  });

  it("get_run_pace", async () => {
    expectContract(content(await runPaceTool(env, {}, fakeFetch, NOW)), PINNED.get_run_pace);
  });

  it("find_similar_efforts", async () => {
    const withDetail = async (url: string) => url.endsWith("?intervals=true") // the one batch call for the detail rows
      ? new Response(JSON.stringify([{ id: "i100", icu_intervals: [{ type: "WORK", label: "Test", start_time: 600, moving_time: 1200, average_watts: 250, weighted_average_watts: 252, intensity: 100, average_heartrate: 165 }] }]))
      : fakeFetch(url);
    expectContract(content(await similarEffortsTool(env, {}, withDetail as any, NOW)), PINNED.find_similar_efforts);
  });

  it("get_aerobic_efficiency", async () => {
    expectContract(content(await aerobicTool(env, {}, fakeFetch, NOW)), PINNED.get_aerobic_efficiency);
  });

  it("get_activity (summary)", async () => {
    expectContract(content(await activityTool(env, { id: "i100", include_segments: true }, fakeFetch, NOW)), PINNED.get_activity);
  });

  it("get_activity (include_intervals) keeps every summary field and adds the intervals", async () => {
    const withIv = async (url: string) => url.endsWith("/activity/i100?intervals=true") // intervals come with the activity
      ? new Response(JSON.stringify({ ...ride, icu_intervals: [{ type: "WORK", label: "Rep 1", average_watts: 300, weighted_average_watts: 305, average_heartrate: 160 }] }))
      : fakeFetch(url);
    const sc = content(await activityTool(env, { id: "i100", include_segments: true, include_intervals: true }, withIv as any, NOW));
    expectContract(sc, PINNED.get_activity);
    expectContract(sc, PINNED.get_activity_intervals);
  });

  it("get_activity (best_efforts) keeps every summary field and adds the efforts", async () => {
    const withBe = async (url: string) => url.includes("/best-efforts?")
      ? new Response(JSON.stringify({ efforts: [{ start_index: 100, end_index: 1299, average: 262, duration: 1200, distance: 9000 }] }))
      : url.includes("/interval-stats")
        ? new Response(JSON.stringify({ average_heartrate: 168, max_heartrate: 178, decoupling: 2.1 }))
        : fakeFetch(url);
    const sc = content(await activityTool(env, { id: "i100", include_segments: true, best_efforts: [1200] }, withBe as any, NOW));
    expectContract(sc, PINNED.get_activity);
    expectContract(sc, PINNED.get_activity_best_efforts);
  });

  it("get_activity segments via interval-stats", async () => {
    const withStats = async (url: string) => url.includes("/interval-stats")
      ? new Response(JSON.stringify({ average_watts: 300, max_watts: 500, intensity: 95, average_gradient: 5, wbal_start: 20000, wbal_end: 8000, average_heartrate: 160 }))
      : fakeFetch(url);
    const sc = content(await activityTool(env, { id: "i100", include_segments: true }, withStats as any, NOW));
    expectContract(sc, PINNED.get_activity);
    expectContract(sc, PINNED.get_activity_segment_stats);
  });

  it("get_activity (full)", async () => {
    expectContract(content(await activityTool(env, { id: "i100", detail: "full" }, fakeFetch, NOW)), PINNED.get_activity_full);
  });

  it("get_activity_window", async () => {
    const sc = content(await windowTool(env, { id: "i100" }, fakeFetch, NOW));
    expectContract(sc, PINNED.get_activity_window);
    expectContract(sc, PINNED.get_activity_window_interval_stats);
  });
});

describe("contract checker itself", () => {
  it("reports a missing field, a changed type and an empty array", () => {
    const out = { a: { b: 1 }, list: [{ x: "s" }], none: [] };
    expect(problems(out, ["a.b: number", "list[].x: string"])).toEqual([]);
    expect(problems(out, ["a.c: number"])).toHaveLength(1);
    expect(problems(out, ["a.b: string"])).toHaveLength(1);
    expect(problems(out, ["none[].x: string"])).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// OUTPUT SCHEMAS (one generic check). At runtime the MCP SDK REJECTS a tool result whose structuredContent does not match
// the tool's outputSchema, so every result below is parsed with z.object(schema).strict(): a field added to an output but
// not to its schema (or the other way round, a typo) fails here instead of in production. Normal and "unavailable" paths.
// ---------------------------------------------------------------------------------------------
const failingFetch = async () => new Response("down", { status: 500 }); // every intervals.icu call fails

type Case = { name: string; schema: Record<string, z.ZodTypeAny>; run: (fetchFn: any) => Promise<any> };
const READ_CASES: Case[] = [
  { name: "get_snapshot", schema: snapshotOutput, run: (f) => snapshotTool(env, f, NOW) },
  { name: "get_activity (summary)", schema: activityOutput, run: (f) => activityTool(env, { id: "i100" }, f, NOW) },
  { name: "get_activity (full)", schema: activityOutput, run: (f) => activityTool(env, { id: "i100", detail: "full" }, f, NOW) },
  { name: "get_activity (intervals, best efforts)", schema: activityOutput, run: (f) => activityTool(env, { id: "i100", include_intervals: true, best_efforts: [300] }, f, NOW) },
  { name: "get_activity (latest)", schema: activityOutput, run: (f) => activityTool(env, { id: "latest" }, f, NOW) },
  { name: "list_activities", schema: listOutput, run: (f) => listActivitiesTool(env, {}, f, NOW) },
  { name: "get_trends", schema: trendsOutput, run: (f) => trendsTool(env, {}, f, NOW) },
  { name: "get_weekly_summary", schema: weeklyOutput, run: (f) => weeklyTool(env, {}, f, NOW) },
  { name: "get_power_curve", schema: powerCurveOutput, run: (f) => powerCurveTool(env, {}, f, NOW) },
  { name: "get_hr_curve", schema: hrCurveOutput, run: (f) => hrCurveTool(env, {}, f, NOW) },
  { name: "get_run_pace", schema: runPaceOutput, run: (f) => runPaceTool(env, {}, f, NOW) },
  { name: "find_similar_efforts", schema: similarEffortsOutput, run: (f) => similarEffortsTool(env, {}, f, NOW) },
  { name: "get_aerobic_efficiency", schema: aerobicOutput, run: (f) => aerobicTool(env, {}, f, NOW) },
  { name: "get_activity_window", schema: windowOutput, run: (f) => windowTool(env, { id: "i100" }, f, NOW) },
  { name: "get_calendar", schema: calendarOutput, run: (f) => calendarTool(env, {}, f, NOW) },
];

// A tool result is valid if the SDK would accept it: an error result is never checked against the schema; anything else must match exactly.
const schemaProblems = (schema: Record<string, z.ZodTypeAny>, res: any): string[] => {
  if (res.isError) return [];
  if (!res.structuredContent) return ["no structuredContent"];
  const parsed = z.object(schema).strict().safeParse(res.structuredContent);
  return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("output schemas: every read tool's result matches its outputSchema", () => {
  it.each(READ_CASES)("$name (normal data)", async (c) => {
    expect(schemaProblems(c.schema, await c.run(fakeFetch))).toEqual([]);
  });
  it.each(READ_CASES)("$name (intervals.icu unavailable)", async (c) => {
    expect(schemaProblems(c.schema, await c.run(failingFetch))).toEqual([]);
  });
  it("every read tool has a case above", () => {
    const covered = new Set(READ_CASES.map((c) => c.name.replace(/ \(.*\)$/, "")));
    const readTools = Object.keys(toolDescriptions).filter((n) => !(n in writeToolNames));
    expect([...covered].sort()).toEqual(readTools.sort());
  });
});

// The write tools all share writeOutput. Each scenario is one tool call; an undo follows each write so the next one starts clean.
const writeToolNames: Record<string, true> = Object.fromEntries(
  ["update_threshold_settings", "add_calendar_event", "add_activity_note", "set_activity_feedback", "write_week_plan", "update_planned_session",
    "remove_planned_session", "set_wellness_notes", "undo_last_write"].map((n) => [n, true as const]));
const WRITE_ENV: any = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "thresholds,calendar,notes,plan,wellness" };
const WNOW = new Date("2026-12-02T09:00:00Z"); // Wednesday of ISO week 2026W49

// One fake intervals.icu for all write tools: calendar events (liveCalendar), sport-settings, one activity, one wellness day.
function writeApi() {
  const cal = liveCalendar([], {});
  const settings: any[] = [{ id: 7, types: ["Ride", "VirtualRide"], ftp: 263, indoor_ftp: 257, lthr: 168, max_hr: 190, hr_zones: [129, 146, 160, 172, 190], updated: "2026-11-01T00:00:00Z" }];
  const activity: any = { id: "i100", icu_athlete_id: "i0", name: "Race", type: "VirtualRide", source: "ZWIFT", start_date_local: "2026-12-02T18:00:00", icu_rpe: 6, feel: 3, tags: ["race"] };
  const wellness: any = { id: "2026-12-02", weight: 80, hrv: 70, soreness: 2 };
  const json = (b: unknown) => new Response(JSON.stringify(b));
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const path = new URL(url).pathname;
    if (path.includes("/events")) return cal.fetchFn(url, init);
    if (path.includes("/sport-settings")) {
      if (method === "GET") return json(settings);
      Object.assign(settings[0], body);
      return json(settings[0]);
    }
    if (path.endsWith("/messages")) return json({ id: 900, ...body });
    if (path.includes("/activity/")) {
      if (method === "PUT") Object.assign(activity, body);
      return json(activity);
    }
    if (path.includes("/wellness/")) {
      if (method === "PUT") Object.assign(wellness, body);
      return json(wellness);
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn };
}

describe("output schemas: every write tool's result matches writeOutput", () => {
  it("the schema is wired into every registered write tool", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, WRITE_ENV);
    expect(Object.keys(cfgs).sort()).toEqual([
      "add_activity_note", "add_calendar_event", "remove_planned_session", "set_activity_feedback", "set_wellness_notes",
      "undo_last_write", "update_planned_session", "update_threshold_settings", "write_week_plan",
    ]);
    for (const c of Object.values(cfgs)) expect(c.outputSchema).toBe(writeOutput);
  });

  // Each step is [label, call]. The calls share one fake API and one undo log, in this order.
  it("covers dry runs, real writes, no-change answers and undo for every write tool", async () => {
    const { fetchFn } = writeApi();
    const e: any = { ...WRITE_ENV, UNDO_LOG: fakeUndoLog() };
    const week = { date: "2026-12-03", kind: "anchor" as const, name: "FTP test", type: "VirtualRide" as const, duration_minutes: 60, indoor: true };
    const steps: [string, () => Promise<any>][] = [
      ["threshold dry run", () => updateThresholdTool(e, { sport: "Ride", ftp: 270 }, fetchFn, WNOW)],
      ["threshold no change", () => updateThresholdTool(e, { sport: "Ride", ftp: 263 }, fetchFn, WNOW)],
      ["threshold written", () => updateThresholdTool(e, { sport: "Ride", ftp: 270, lthr: 170, dry_run: false }, fetchFn, WNOW)],
      ["undo dry run", () => undoLastWriteTool(e, {}, fetchFn, WNOW)],
      ["undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["calendar dry run", () => addCalendarEventTool(e, { category: "SICK", start_date: "2026-12-01", end_date: "2026-12-02", name: "Flu" }, fetchFn, WNOW)],
      ["calendar written", () => addCalendarEventTool(e, { category: "SICK", start_date: "2026-12-01", end_date: "2026-12-02", name: "Flu", dry_run: false }, fetchFn, WNOW)],
      ["calendar no change", () => addCalendarEventTool(e, { category: "SICK", start_date: "2026-12-01", end_date: "2026-12-02", name: "Flu", dry_run: false }, fetchFn, WNOW)],
      ["calendar undo dry run", () => undoLastWriteTool(e, {}, fetchFn, WNOW)],
      ["calendar undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["note dry run", () => addActivityNoteTool(e, { activity_id: "i100", text: "Good legs." }, fetchFn, WNOW)],
      ["note written", () => addActivityNoteTool(e, { activity_id: "i100", text: "Good legs.", dry_run: false }, fetchFn, WNOW)],
      ["feedback dry run", () => setActivityFeedbackTool(e, { activity_id: "i100", rpe: 7, add_tags: ["key"] }, fetchFn, WNOW)],
      ["feedback no change", () => setActivityFeedbackTool(e, { activity_id: "i100", rpe: 6 }, fetchFn, WNOW)],
      ["feedback written", () => setActivityFeedbackTool(e, { activity_id: "i100", rpe: 7, add_tags: ["key"], dry_run: false }, fetchFn, WNOW)],
      ["feedback undo dry run", () => undoLastWriteTool(e, {}, fetchFn, WNOW)],
      ["feedback undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["wellness dry run", () => setWellnessNotesTool(e, { date: "2026-12-02", soreness: "high", comments: "Tired legs" }, fetchFn, WNOW)],
      ["wellness no change", () => setWellnessNotesTool(e, { date: "2026-12-02", soreness: "avg" }, fetchFn, WNOW)],
      ["wellness written", () => setWellnessNotesTool(e, { date: "2026-12-02", soreness: "high", comments: "Tired legs", dry_run: false }, fetchFn, WNOW)],
      ["wellness undo dry run", () => undoLastWriteTool(e, {}, fetchFn, WNOW)],
      ["wellness undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["plan dry run", () => writeWeekPlanTool(e, { sessions: [week] }, fetchFn, WNOW)],
      ["plan written", () => writeWeekPlanTool(e, { sessions: [week], dry_run: false }, fetchFn, WNOW)],
      ["plan no change", () => writeWeekPlanTool(e, { sessions: [week] }, fetchFn, WNOW)],
      ["plan session update dry run", () => updatePlannedSessionTool(e, { key: "gman-2026W49-thu-ftp-test", changes: { date: "2026-12-04" } }, fetchFn, WNOW)],
      ["plan session updated", () => updatePlannedSessionTool(e, { key: "gman-2026W49-thu-ftp-test", changes: { date: "2026-12-04" }, dry_run: false }, fetchFn, WNOW)],
      ["plan session no change", () => updatePlannedSessionTool(e, { key: "gman-2026W49-fri-ftp-test", changes: { name: "FTP test" } }, fetchFn, WNOW)],
      ["plan session undo", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["plan undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["plan rewritten", () => writeWeekPlanTool(e, { sessions: [week], dry_run: false }, fetchFn, WNOW)],
      ["plan remove dry run", () => removePlannedSessionTool(e, { key: "gman-2026W49-thu-ftp-test" }, fetchFn, WNOW)],
      ["plan removed", () => removePlannedSessionTool(e, { key: "gman-2026W49-thu-ftp-test", dry_run: false }, fetchFn, WNOW)],
      ["plan remove undo dry run", () => undoLastWriteTool(e, {}, fetchFn, WNOW)],
      ["plan remove undo written", () => undoLastWriteTool(e, { dry_run: false }, fetchFn, WNOW)],
      ["nothing left to undo", () => undoLastWriteTool({ ...e, UNDO_LOG: fakeUndoLog() }, {}, fetchFn, WNOW)],
    ];
    const bad: string[] = [];
    for (const [label, call] of steps) {
      const res = await call();
      bad.push(...schemaProblems(writeOutput, res).map((p) => `${label}: ${p}`));
    }
    expect(bad).toEqual([]);
  });
});
