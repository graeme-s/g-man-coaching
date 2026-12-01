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

// MCP TOOLS ONLY (the page's ?mode=snapshot JSON is untouched): early in the morning today's wellness record is often
// empty (no HRV, resting HR or sleep yet). For each value use today's if present, else YESTERDAY's (never older),
// and report which day each value came from. Weight is the one exception: it changes slowly, so if yesterday has none
// either we keep the snapshot's older "most recent weight in 14 days" and report its own date.
export function wellnessWithFallback(
  snapshotWellness: Record<string, any>, today: string, todayRecord: any, days: any[],
) {
  const yesterday = shiftDate(today, -1);
  const yRecord = days.find((d) => d?.id === yesterday);
  // One reader per value, each returning a number or null. Sleep of 0 means "not recorded".
  const read: Record<string, (r: any) => number | null> = {
    hrv: (r) => HRV_FIELDS.map((f) => r?.[f]).find((v) => v != null) ?? null,
    restingHR: (r) => r?.restingHR ?? null,
    sleepSecs: (r) => (r?.sleepSecs > 0 ? r.sleepSecs : null),
    steps: (r) => r?.steps ?? null,
    weight: (r) => r?.weight ?? null,
  };
  const wellness: Record<string, any> = { ...snapshotWellness };
  const dates: Record<string, string> = {};
  for (const [name, get] of Object.entries(read)) {
    const t = get(todayRecord), y = get(yRecord);
    if (t !== null) { wellness[name] = t; dates[name] = today; }
    else if (y !== null) { wellness[name] = y; dates[name] = yesterday; }
    else if (name === "weight" && snapshotWellness.weight != null) {
      wellness[name] = snapshotWellness.weight;
      const older = days.slice().reverse().find((d) => d?.weight === snapshotWellness.weight && typeof d?.id === "string");
      if (older) dates[name] = older.id;
    } else wellness[name] = null;
  }
  return { wellness, wellness_dates: dates };
}

// Everything the snapshot needs, in one fetch: the page JSON (`snapshot`), the raw sorted
// activities (for MCP tool extras like start time) and the sync freshness. Same 3 requests as before.
export async function buildSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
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
  // Today's record counts too (the range call may not include fresh edits).
  const sync = syncFreshness(rawActivities, [...wellnessDays, ...(w && typeof w === "object" ? [{ id: today, ...w }] : [])]);
  return { snapshot, rawActivities, sync, wellnessToday: w, wellnessDays };
}

// ?mode=snapshot: today's wellness, latest fitness numbers, and the last 14 days of activities
// (recentActivities is sorted newest first). Unchanged JSON: the page depends on it.
export async function getSnapshot(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  return (await buildSnapshot(env, now, fetchFn)).snapshot;
}

// ?mode=latest: the newest activity in the 14-day list (greatest start time, whatever order
// intervals.icu returns them in), as the raw intervals.icu object. undefined if there are none.
export async function getLatest(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn) {
  const { today, ago14 } = window14(env, now);
  const data = await getActivities(env, ago14, today, fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  return sortNewestFirst(data)[0];
}
