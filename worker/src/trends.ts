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
import { splitDuplicates } from "./duplicates";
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

export const METRICS = ["weight", "hrv", "restingHR", "sleepSecs", "eftp", "ctl", "atl", "form", "form_pct", "ramp", "steps"] as const;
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
};

const MIN_ROLLING_VALUES = 4; // a 7-day average needs at least 4 days of data

export type Point = { date: string; value: number | null };
export type Direction = "up" | "down" | "flat";
export interface MetricTrend {
  series: Point[];
  rolling7?: Point[]; // only for weight, hrv, restingHR, sleepSecs, steps
  current: number | null;
  avg7: number | null;
  change7d: number | null;
  change28d: number | null;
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
export function buildMetric(metric: Metric, dates: string[], raw: (number | null)[], padding: number): MetricTrend {
  const smoothed = (ROLLING_METRICS as readonly string[]).includes(metric);
  const base = metric === "eftp" ? stepSeries(raw) : raw;
  const rolling = rollingAverage(base);
  // For noisy metrics the changes compare the rolling average (single days are too jumpy).
  const basis = smoothed ? rolling : base;
  const toPoints = (vals: (number | null)[]): Point[] =>
    vals.slice(padding).map((value, i) => ({ date: dates[padding + i], value }));

  const w = latestAndEarlier(basis.slice(padding), 7);
  const m = latestAndEarlier(basis.slice(padding), 28);
  const change28d = change(m.current, m.earlier);
  // "current" is the latest real (or carried-forward, for eftp) value, not the average.
  const cur = latestAndEarlier(base.slice(padding), 0).current;
  const avg7 = rolling.slice(padding).reduceRight<number | null>((acc, v) => acc ?? v, null);

  const out: MetricTrend = {
    series: toPoints(base),
    current: cur,
    avg7,
    change7d: change(w.current, w.earlier),
    change28d,
    direction: direction(metric, change28d, m.earlier),
  };
  if (smoothed) out.rolling7 = toPoints(rolling);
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
  const PAD = 7; // extra days before the window so the first rolling averages are valid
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
    result.metrics[m] = buildMetric(m, dates, raw[m], PAD);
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

// Fetch wellness for the window (one call; plus one activities call when eftp is asked for, in parallel) and compute the trends. Cached for 1 hour in the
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
  const oldest = shiftDate(today, -(days - 1 + 7));
  const [records, activities] = await Promise.all([
    getWellnessRange(env, oldest, today, fetchFn),
    metrics.includes("eftp") ? getActivities(env, oldest, today, fetchFn) : Promise.resolve(null),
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
