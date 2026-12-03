// The pinned field lists for every tool (see the rules at the top of contract.test.ts). Kept apart so dashboardcontract.test.ts can read them too.
const ACTIVITY_ROW = [ // one activity in recentActivities (get_snapshot) and activities (list_activities)
  "date: string", "name: string", "type: string", "movingTimeSecs: number", "distanceMetres: number", "avgHR: number",
  "hrLoad: number", "trainingLoad: number", "avgPower: number", "normalisedPower: number", "eftp: number", "calories: number",
  "elevationGain: number", "hrZoneTimes: array", "startLocal: string", "id: string", "is_race: boolean",
  "can_edit_feedback: boolean", // added by #63 (source is a string only when the record has one, so it is not pinned here)
];

// Added to get_snapshot when a race is booked (the fixture calendar has one). Exported so the dashboard test counts them as pinned.
export const SNAPSHOT_NEXT_RACE = ["next_race.name: string", "next_race.date: string", "next_race.category: string", "next_race.days_until: number", "days_to_next_race: number"];

const TRENDS_METRIC = ["series: array", "current: number", "avg7: number", "change7d: number", "change28d: number", "direction: string"];

export const PINNED: Record<string, string[]> = {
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
    "readiness.form.percent: number", "readiness.hrv.low: number", "readiness.hrv.high: number",
    "readiness.hrv.last_known.value: number", "readiness.hrv.last_known.date: string", "readiness.restingHR.last_known.value: number", "readiness.restingHR.last_known.date: string",
    "readiness.sleep.last_known.hours: number", "readiness.sleep.last_known.date: string",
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
    "metrics.weight.series[].date: string", "metrics.weight.rolling7[].date: string", "metrics.weight.change28d_basis.then_n: number",
  ],

  get_weekly_summary: [
    "as_of: string", "target: number", "current_streak: number",
    "this_week.sessions: number", "this_week.target: number", "this_week.remaining: number",
    "weeks[].week_start: string", "weeks[].in_progress: boolean", "weeks[].sessions: number", "weeks[].target: number", "weeks[].hit: boolean",
    "weeks[].strength_sessions: number", "weeks[].total_load: number",
    "planned: object", "planned.week: string", "planned.bonus_planned: number", "planned.bonus_done: number", "planned.anchors_planned: number", "planned.anchors_done: number", "anchors_planned: number", "anchors_done: number", // added by #56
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
    "buckets[].previous.bpm: number", "buckets[].previous.minutes: number", "buckets[].change_bpm: number", "buckets[].direction: string",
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

// Fields that only appear in a situation the main fixture does not have. contract.test.ts runs each list on a second small fixture.
// Sport settings with a combined Ride / VirtualRide record (get_snapshot).
export const SNAPSHOT_RIDE_SETTINGS = [
  ...["Ride", "VirtualRide"].flatMap((s) => [`settings.sports.${s}.ftp: number`, `settings.sports.${s}.indoor_ftp: number`, `settings.sports.${s}.lthr: number`, `settings.sports.${s}.updated: string`]),
];
// Points of a metric that have a value (the 90-day series starts with days that have none, so only the points with values are checked).
export const TRENDS_VALUES = ["metrics.weight.series[].value: number", "metrics.weight.rolling7[].value: number"];
// A noisy metric with fewer than 3 values on one side of its 28-day change.
export const TRENDS_LOW_DATA = ["metrics.weight.low_data: boolean"];
// This week's planned sessions (calendar events written by the connector for the current week).
export const WEEKLY_PLANNED_SESSIONS = [
  "planned.sessions: array", "planned.sessions[].date: string", "planned.sessions[].kind: string", "planned.sessions[].name: string", "planned.sessions[].type: string", "planned.sessions[].done: boolean",
];
