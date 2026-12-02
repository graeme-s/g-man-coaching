// Trends: turns daily intervals.icu wellness records into series, rolling averages and "direction of travel".
// The maths is in small pure functions (easy to test); getTrends() does the one intervals.icu call.
import {
  HRV_FIELDS,
  getActivities,
  type FetchFn,
  type IntervalsEnv,
  getWellnessRange,
  localDate,
  shiftDate,
  todayFor,
} from "./intervals";
import { hasPower, splitDuplicates } from "./duplicates";
import { type FormMode, type FormZone, formPercent, parseFormMode, zoneFor } from "./form";

export const DEFAULT_TREND_DAYS = 90;
export const MAX_TREND_DAYS = 365;
const CACHE_SECONDS = 60 * 60; // responses are cached for 1 hour

// ---------------------------------------------------------------------------------------------
// FIELD MAPPING. Every intervals.icu field name used for trends is listed here, in one place.
// ASSUMPTION: these names were NOT checked against a real response (no access when written).
// If a metric comes back empty, check the name here first.
//   weight, restingHR, sleepSecs, ctl, atl: assumed to be wellness fields with these exact names.
//   hrv: HRV_FIELDS from intervals.ts (hrv, then hrv4TrainingHRV, then hrvSDNN), shared with the snapshot.
//   form: not an intervals.icu field; computed as ctl - atl. form_pct = (ctl - atl) / ctl * 100 (see form.ts).
//   ramp: wellness `rampRate` (CTL points per week).
//   steps: wellness `steps` (also shown in the snapshot).
//   eftp: CONFIRMED by the coach (30 Nov 2026): the activity field `icu_rolling_ftp` (matches the 248 W shown in
//         intervals.icu). Source = the latest non-duplicate cycling activity (type Ride or VirtualRide) of each day.
//         FALLBACK only when no activity in the window has it: the wellness `sportInfo` array (entries like
//         { type, eftp }; ASSUMPTION, never seen in real data). We prefer type "Ride", else the first numeric eftp.
//   z2_efficiency: CONFIRMED field names from the OpenAPI spec (docs/intervals-openapi.json, Activity schema):
//         `icu_power_hr_z2` (number, watts per bpm in Z2) and `icu_power_hr_z2_mins` (integer, minutes spent in Z2).
//         Reference values from the coach: 23 Nov 1.34 (8 min, excluded), 29 Nov 1.38 (26 min, included).
//         Same activities as eFTP (one fetch is shared). Rule (ticket #50): non-duplicate, real power (hasPower from
//         duplicates.ts, never `type` or `trainer`) and at least Z2_MIN_MINUTES minutes in Z2.
// ---------------------------------------------------------------------------------------------
export const FIELDS = {
  weight: ["weight"],
  restingHR: ["restingHR"],
  sleepSecs: ["sleepSecs"],
  hrv: HRV_FIELDS, // tried in order
  ctl: ["ctl"],
  atl: ["atl"],
  ramp: ["rampRate"],
  steps: ["steps"],
} as const;
const EFTP_PREFERRED_TYPE = "Ride";
// Activity side of eFTP (see table above).
export const EFTP_ACTIVITY = { field: "icu_rolling_ftp", types: ["Ride", "VirtualRide"], date: "start_date_local" } as const;
export const EFTP_SOURCE_ACTIVITIES = "activities.icu_rolling_ftp";
export const EFTP_SOURCE_FALLBACK = "FALLBACK wellness.sportInfo (no activity had icu_rolling_ftp)";

// Z2 power:HR (aerobic efficiency) of indoor rides. Field names are in the table at the top of this file.
export const Z2_ACTIVITY = { value: "icu_power_hr_z2", minutes: "icu_power_hr_z2_mins", date: "start_date_local" } as const;
export const Z2_MIN_MINUTES = 20; // a ride with less time in Z2 says little about aerobic efficiency, so it is left out

export const METRICS = ["weight", "hrv", "restingHR", "sleepSecs", "eftp", "ctl", "atl", "form", "form_pct", "ramp", "steps", "z2_efficiency"] as const;
export type Metric = (typeof METRICS)[number];

// Metrics that are noisy day to day, so they also get a 7-day rolling average.
export const ROLLING_METRICS: readonly Metric[] = ["weight", "hrv", "restingHR", "sleepSecs", "steps"];

// How far change28d may move before direction stops being "flat". Tune here.
// Units: weight kg, hrv ms, restingHR bpm, sleepSecs seconds, ctl/atl/form points, ramp CTL points/week, steps per day (7-day average).
// eftp is different: its threshold is relative (0.02 = 2% of the value 28 days ago).
export const FLAT_THRESHOLDS: Record<Metric, { amount: number; relative?: boolean }> = {
  weight: { amount: 0.5 },
  hrv: { amount: 3 },
  restingHR: { amount: 2 },
  sleepSecs: { amount: 20 * 60 },
  eftp: { amount: 0.02, relative: true },
  ctl: { amount: 3 },
  atl: { amount: 5 },
  form: { amount: 5 },
  form_pct: { amount: 5 }, // percentage points
  ramp: { amount: 1 }, // CTL points per week (confirmed by the coach)
  steps: { amount: 1000 }, // steps per day, compared on the 7-day average (confirmed by the coach)
  z2_efficiency: { amount: 0.03 }, // W per bpm (confirmed by the coach in ticket #50)
};

// Metrics whose 28-day change uses the "available days" method (averages of the days that have data, see NOISY_CHANGE).
// These are the rolling metrics plus z2_efficiency, which only has a value on days with a long enough Z2 ride.
export const AVAILABLE_DAYS_METRICS: readonly Metric[] = [...ROLLING_METRICS, "z2_efficiency"];

// Days of history fetched before the returned window. The 28-day change may look back as far as 42 days
// from today (see NOISY_CHANGE below), so this must be at least that. It also warms up the rolling average.
export const HISTORY_PAD = 42;

// Windows for the change of the noisy metrics. All counted in days back from today (0 = today, -7 = a week ago).
// "Now" = the last 7 days, widened to the last 14 if empty.
// 28-day "then": 7 days centred on 28 days ago (-31..-25); if empty +-7 days (-35..-21); if still empty the
//   week before that (-42..-36), and never further back than 42 days.
// 7-day "then": 7 days centred on 7 days ago would overlap "now", so the window is cut off where "now" starts:
//   +-3 days (-10..-7), then +-5 days (-12..-7). No further fallback.
const NOISY_CHANGE = {
  now: [6, 13], // days back (inclusive) for the first try and the widened try
  then28: [[-31, -25], [-35, -21], [-42, -36]],
  then7: [[-10, -7], [-12, -7]],
  lowDataBelow: 3, // fewer values than this on either side sets low_data
} as const;

const MIN_ROLLING_VALUES = 4; // a 7-day average needs at least 4 days of data

export type Point = { date: string; value: number | null };
export type Direction = "up" | "down" | "flat";
// Which days stood behind a noisy metric's 28-day change: the "now" window and the "then" window, each with
// its first and last date and how many daily values were actually found in it.
export interface ChangeBasis {
  now_from: string;
  now_to: string;
  now_n: number;
  then_from: string;
  then_to: string;
  then_n: number;
}
export interface MetricTrend {
  series: Point[];
  rolling7?: Point[]; // only for weight, hrv, restingHR, sleepSecs, steps
  current: number | null;
  avg7: number | null;
  change7d: number | null;
  change28d: number | null;
  change28d_basis?: ChangeBasis; // noisy metrics only, when change28d exists: which days were averaged
  low_data?: true; // noisy metrics only: either side of change28d rests on fewer than 3 values
  direction: Direction | null;
  zone?: FormZone | null; // form and form_pct only: band of the latest day, under FORM_BAND_MODE
  source?: string; // eftp only: where the values came from (activities, or the sportInfo fallback)
}
export interface TrendsResult {
  days: number;
  from: string;
  to: string;
  metrics: Partial<Record<Metric, MetricTrend>>;
}

export class TrendsInputError extends Error {}

// ---------- pure functions ----------

const round2 = (n: number) => Math.round(n * 100) / 100;
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Rolling 7-day average. Each day averages the available values of that day and the 6 before it;
// needs at least 4 of the 7, otherwise null (never 0).
export function rollingAverage(values: (number | null)[], window = 7, minValues = MIN_ROLLING_VALUES): (number | null)[] {
  return values.map((_, i) => {
    const slice = values.slice(Math.max(0, i - window + 1), i + 1).filter((v): v is number => v !== null);
    if (slice.length < minValues) return null;
    return round2(slice.reduce((a, b) => a + b, 0) / slice.length);
  });
}

// Step series: gaps repeat the last known value (days before the first known value stay null).
export function stepSeries(values: (number | null)[]): (number | null)[] {
  let last: number | null = null;
  return values.map((v) => {
    if (v !== null) last = v;
    return last;
  });
}

// Latest non-null value plus the value `daysBack` days before that day (null if not available).
export function latestAndEarlier(values: (number | null)[], daysBack: number) {
  let i = values.length - 1;
  while (i >= 0 && values[i] === null) i--;
  if (i < 0) return { current: null, earlier: null };
  return { current: values[i], earlier: i - daysBack >= 0 ? values[i - daysBack] : null };
}

// current minus earlier (null if either is missing).
export function change(current: number | null, earlier: number | null): number | null {
  return current === null || earlier === null ? null : round2(current - earlier);
}

// up / down / flat for a 28-day change, using the metric's threshold. null if there is no change figure.
export function direction(metric: Metric, change28d: number | null, value28dAgo: number | null): Direction | null {
  if (change28d === null) return null;
  const t = FLAT_THRESHOLDS[metric];
  let limit = t.amount;
  if (t.relative) {
    if (value28dAgo === null) return null;
    limit = Math.abs(value28dAgo) * t.amount;
  }
  if (Math.abs(change28d) <= limit) return "flat";
  return change28d > 0 ? "up" : "down";
}

// Mean of the available values in a window of days counted back from the last day (offsets -6..0 = the last 7 days).
// Returns the date range looked at and how many values were found (n = 0 means no data, mean = null).
export function windowMean(values: (number | null)[], dates: string[], fromOffset: number, toOffset: number) {
  const last = values.length - 1;
  const lo = Math.max(0, last + fromOffset);
  const hi = Math.min(last, last + toOffset);
  const found = hi >= lo ? values.slice(lo, hi + 1).filter((v): v is number => v !== null) : [];
  return {
    from: dates[lo],
    to: dates[Math.max(lo, hi)],
    n: found.length,
    mean: found.length ? found.reduce((a, b) => a + b, 0) / found.length : null,
  };
}

// Level of a noisy metric today: mean of the last 7 days, else of the last 14 days (startOffset = where that window starts).
export function nowLevel(values: (number | null)[], dates: string[]) {
  const [short, wide] = NOISY_CHANGE.now;
  const first = windowMean(values, dates, -short, 0);
  if (first.n > 0) return { ...first, startOffset: -short };
  return { ...windowMean(values, dates, -wide, 0), startOffset: -wide };
}

// Level of a noisy metric "then": the first window in the list that has any data (null if none does).
// A window may be cut so it ends before `nowStartOffset` (the first day of the "now" window), so the two never overlap.
export function thenLevel(values: (number | null)[], dates: string[], windows: readonly (readonly [number, number])[], nowStartOffset = 0) {
  for (const [from, to] of windows) {
    const end = Math.min(to, nowStartOffset - 1);
    if (end < from) continue;
    const w = windowMean(values, dates, from, end);
    if (w.n > 0) return w;
  }
  return null;
}

// Z2 power:HR per day from activities (W/bpm). Keeps only non-duplicate rides with real power and at least
// Z2_MIN_MINUTES in Z2; if two rides qualify on one day their values are averaged. Null where the day has none.
export function z2FromActivities(activities: any[], dates: string[]): (number | null)[] {
  const { kept } = splitDuplicates(activities);
  const perDay = new Map<string, number[]>();
  for (const a of kept) {
    const value = asNum(a?.[Z2_ACTIVITY.value]);
    const mins = asNum(a?.[Z2_ACTIVITY.minutes]);
    const start = a?.[Z2_ACTIVITY.date];
    if (value === null || value <= 0 || mins === null || mins < Z2_MIN_MINUTES || typeof start !== "string") continue;
    if (!hasPower(a)) continue; // indoor = has power; type and trainer are never used
    const day = start.slice(0, 10);
    perDay.set(day, [...(perDay.get(day) ?? []), value]);
  }
  return dates.map((d) => {
    const v = perDay.get(d);
    return v ? round2(v.reduce((x, y) => x + y, 0) / v.length) : null;
  });
}

// Form = fitness minus fatigue; null if either is missing.
export const computeForm = (ctl: number | null, atl: number | null) => (ctl === null || atl === null ? null : round2(ctl - atl));

// First numeric field from a record, in the order given (used for the hrv fallback).
export function firstNumber(rec: any, names: readonly string[]): number | null {
  for (const n of names) {
    const v = asNum(rec?.[n]);
    if (v !== null) return v;
  }
  return null;
}

// eFTP from a wellness record's sportInfo list: prefer "Ride", else any entry with a numeric eftp.
export function extractEftp(sportInfo: unknown): number | null {
  if (!Array.isArray(sportInfo)) return null;
  const withEftp = sportInfo.filter((s) => asNum(s?.eftp) !== null);
  const pick = withEftp.find((s) => s.type === EFTP_PREFERRED_TYPE) ?? withEftp[0];
  return pick ? (pick.eftp as number) : null;
}

// eFTP per day from activities: the latest non-duplicate cycling activity of each day wins.
// Returns one value per date (null where the day has no cycling activity), plus whether any value was found.
export function eftpFromActivities(activities: any[], dates: string[]): { values: (number | null)[]; found: boolean } {
  const { kept } = splitDuplicates(activities);
  const best = new Map<string, { start: string; value: number }>(); // date -> latest activity that day
  for (const a of kept) {
    const value = asNum(a?.[EFTP_ACTIVITY.field]);
    const start = a?.[EFTP_ACTIVITY.date];
    if (value === null || typeof start !== "string") continue;
    if (!(EFTP_ACTIVITY.types as readonly string[]).includes(String(a.type))) continue;
    const day = start.slice(0, 10);
    const cur = best.get(day);
    if (!cur || start > cur.start) best.set(day, { start, value });
  }
  const values = dates.map((d) => best.get(d)?.value ?? null);
  return { values, found: values.some((v) => v !== null) };
}

// Build one metric's output from its daily values (oldest first). `padding` = number of leading
// days that are only there to warm up the rolling average and are not returned.
// `excludeToday` (used for steps): today's value is a partial running count, so it is left out of rolling7, avg7 and
// the change windows. It stays in `series` and `current`. Today is the last entry of `raw`.
export function buildMetric(metric: Metric, dates: string[], raw: (number | null)[], padding: number, excludeToday = false): MetricTrend {
  const smoothed = (AVAILABLE_DAYS_METRICS as readonly string[]).includes(metric);
  const hasRolling = (ROLLING_METRICS as readonly string[]).includes(metric);
  const base = metric === "eftp" ? stepSeries(raw) : raw;
  // What the averages and changes are worked out from: the same values, but without today when asked.
  const calc = excludeToday ? [...base.slice(0, -1), null] : base;
  const rolling = rollingAverage(calc);
  if (excludeToday && rolling.length) rolling[rolling.length - 1] = null; // today gets no average point
  const basis = base;
  const toPoints = (vals: (number | null)[]): Point[] =>
    vals.slice(padding).map((value, i) => ({ date: dates[padding + i], value }));

  // Smooth metrics (ctl, eftp, ...): exact value now vs exactly 7 / 28 days earlier.
  const w = latestAndEarlier(basis.slice(padding), 7);
  const m = latestAndEarlier(basis.slice(padding), 28);
  let change7d = change(w.current, w.earlier);
  let change28d = change(m.current, m.earlier);
  let thenFor28 = m.earlier;
  let changeBasis: ChangeBasis | undefined;
  let lowData = false;
  if (smoothed) {
    // Noisy metrics (weight, hrv, ...): compare the mean of the days that exist around each point (see NOISY_CHANGE).
    // With today excluded, "the last 7 days" end yesterday: the windows are shifted back one day.
    const used = excludeToday ? calc.slice(0, -1) : calc;
    const usedDates = excludeToday ? dates.slice(0, -1) : dates;
    const now = nowLevel(used, usedDates);
    const then28 = now.n ? thenLevel(used, usedDates, NOISY_CHANGE.then28) : null;
    const then7 = now.n ? thenLevel(used, usedDates, NOISY_CHANGE.then7, now.startOffset) : null;
    change28d = now.mean !== null && then28?.mean != null ? round2(now.mean - then28.mean) : null;
    change7d = now.mean !== null && then7?.mean != null ? round2(now.mean - then7.mean) : null;
    thenFor28 = then28?.mean ?? null;
    if (change28d !== null && then28) {
      changeBasis = { now_from: now.from, now_to: now.to, now_n: now.n, then_from: then28.from, then_to: then28.to, then_n: then28.n };
      lowData = now.n < NOISY_CHANGE.lowDataBelow || then28.n < NOISY_CHANGE.lowDataBelow;
    }
  }
  // "current" is the latest real (or carried-forward, for eftp) value, not the average.
  const cur = latestAndEarlier(base.slice(padding), 0).current;
  let avg7 = rolling.slice(padding).reduceRight<number | null>((acc, v) => acc ?? v, null);
  // z2_efficiency has a value only on days with a qualifying ride, so the "4 of 7 days" rule would almost always give
  // nothing. Its 7-day average is simply the mean of the rides in the last 7 days (null if there are none).
  if (metric === "z2_efficiency") {
    const w7 = windowMean(calc, dates, -6, 0);
    avg7 = w7.mean === null ? null : round2(w7.mean);
  }

  const out: MetricTrend = {
    series: toPoints(base),
    current: cur,
    avg7,
    change7d,
    change28d,
    direction: direction(metric, change28d, thenFor28),
  };
  if (changeBasis) out.change28d_basis = changeBasis;
  if (lowData) out.low_data = true;
  if (hasRolling) out.rolling7 = toPoints(rolling);
  return out;
}

// Check and normalise the metrics list. Empty or missing means all metrics.
export function parseMetrics(input: string[] | undefined): Metric[] {
  const list = (input ?? []).map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return [...METRICS];
  const bad = list.filter((m) => !(METRICS as readonly string[]).includes(m));
  if (bad.length) throw new TrendsInputError(`Unknown metric(s): ${bad.join(", ")}. Valid metrics: ${METRICS.join(", ")}`);
  return METRICS.filter((m) => list.includes(m)); // de-duplicated, fixed order
}

// Whole number of days, kept between 1 and 365.
export const clampDays = (d: unknown) => {
  const n = typeof d === "number" && Number.isFinite(d) ? Math.floor(d) : DEFAULT_TREND_DAYS;
  return Math.min(Math.max(n, 1), MAX_TREND_DAYS);
};

// Turn raw wellness records into trends. `now` and the records are passed in, so this is easy to test.
// Dates are counted back from "today" in the athlete's timezone.
export function computeTrends(records: any[], days: number, metrics: Metric[], now: Date, timeZone?: string, mode: FormMode = "percent", activities: any[] | null = null): TrendsResult {
  const PAD = HISTORY_PAD; // extra days before the window: warm-up for rolling averages and look-back for the changes
  const dates: string[] = [];
  const today = localDate(now, timeZone);
  for (let i = days - 1 + PAD; i >= 0; i--) dates.push(shiftDate(today, -i));
  const byDate = new Map<string, any>();
  for (const r of Array.isArray(records) ? records : []) {
    if (typeof r?.id === "string") byDate.set(r.id.slice(0, 10), r);
  }
  const daily = (pick: (rec: any) => number | null) => dates.map((d) => (byDate.has(d) ? pick(byDate.get(d)) : null));

  const raw: Record<Metric, (number | null)[]> = {
    weight: daily((r) => firstNumber(r, FIELDS.weight)),
    hrv: daily((r) => firstNumber(r, FIELDS.hrv)),
    restingHR: daily((r) => firstNumber(r, FIELDS.restingHR)),
    sleepSecs: daily((r) => firstNumber(r, FIELDS.sleepSecs)),
    ctl: daily((r) => firstNumber(r, FIELDS.ctl)),
    atl: daily((r) => firstNumber(r, FIELDS.atl)),
    eftp: daily((r) => extractEftp(r.sportInfo)),
    ramp: daily((r) => firstNumber(r, FIELDS.ramp)),
    steps: daily((r) => firstNumber(r, FIELDS.steps)),
    z2_efficiency: Array.isArray(activities) ? z2FromActivities(activities, dates) : dates.map(() => null),
    form: [],
    form_pct: [],
  };
  // eFTP: from activities when any has a value, otherwise the sportInfo fallback (flagged in `source`).
  const fromActivities = Array.isArray(activities) ? eftpFromActivities(activities, dates) : null;
  const eftpFromActs = !!fromActivities?.found;
  if (fromActivities?.found) raw.eftp = fromActivities.values;
  raw.form = raw.ctl.map((c, i) => computeForm(c, raw.atl[i]));
  raw.form_pct = raw.ctl.map((c, i) => formPercent(c, raw.atl[i]));

  const result: TrendsResult = { days, from: dates[PAD], to: dates[dates.length - 1], metrics: {} };
  for (const m of metrics) {
    result.metrics[m] = buildMetric(m, dates, raw[m], PAD, m === "steps"); // steps: today is partial, so excluded from averages/changes
    if (m === "eftp") result.metrics[m]!.source = eftpFromActs ? EFTP_SOURCE_ACTIVITIES : EFTP_SOURCE_FALLBACK;
    if (m === "form" || m === "form_pct") {
      // Zone of the latest day that has both CTL and ATL, read as % of CTL or absolute points per `mode`.
      let i = raw.form.length - 1;
      while (i >= 0 && raw.form[i] === null) i--;
      result.metrics[m]!.zone = i < 0 ? null : zoneFor(raw.ctl[i], raw.atl[i], mode);
    }
  }
  return result;
}

// ---------- fetching and caching ----------

// Where cached responses live. null (tests) switches caching off.
type CacheLike = Pick<Cache, "match" | "put"> | null;

// Fetch wellness for the window (one call; plus one activities call when eftp or z2_efficiency is asked for, in parallel) and compute the trends. Cached for 1 hour in the
// Workers Cache API (not KV: KV has a tight free daily write limit).
export async function getTrends(
  env: IntervalsEnv,
  args: { days?: number; metrics?: string[] } = {},
  now: Date = new Date(),
  fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<TrendsResult> {
  const days = clampDays(args.days);
  const metrics = parseMetrics(args.metrics);
  const mode = parseFormMode(env.FORM_BAND_MODE);

  const key = new Request(`https://trends.cache.invalid/?days=${days}&mode=${mode}&metrics=${[...metrics].sort().join(",")}`);
  const hit = await cache?.match(key);
  if (hit) return hit.json();

  const today = todayFor(env, now);
  const oldest = shiftDate(today, -(days - 1 + HISTORY_PAD));
  const [records, activities] = await Promise.all([
    getWellnessRange(env, oldest, today, fetchFn),
    metrics.includes("eftp") || metrics.includes("z2_efficiency") ? getActivities(env, oldest, today, fetchFn) : Promise.resolve(null),
  ]);
  if (!Array.isArray(records)) throw new Error("Unexpected response from intervals.icu");
  if (activities !== null && !Array.isArray(activities)) throw new Error("Unexpected response from intervals.icu");
  const result = computeTrends(records, days, metrics, now, env.TIMEZONE || undefined, mode, activities);

  await cache?.put(
    key,
    new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
    }),
  );
  return result;
}
