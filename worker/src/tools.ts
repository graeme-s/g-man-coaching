// The three MCP tools: schemas, descriptions and handler functions.
// Handlers are plain functions (env in, result out) so tests can call them without an MCP connection.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv, getActivities, shiftDate, todayFor } from "./intervals";
import { getLatest, getSnapshot, mapActivity, sortNewestFirst } from "./snapshot";
import { DEFAULT_TREND_DAYS, MAX_TREND_DAYS, METRICS, getTrends } from "./trends";

export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 90;

// Explains the jargon once; reused in every description so Claude reads the numbers correctly.
const GLOSSARY =
  "Units: weight in kg, restingHR and avgHR in bpm, hrv in ms, sleepSecs/movingTimeSecs in seconds, " +
  "distanceMetres and elevationGain in metres, eftp in W (watts), calories in kcal. " +
  "CTL = fitness (training load weighted over the last 42 days). " +
  "ATL = fatigue (training load weighted over the last 7 days). " +
  "Form = CTL - ATL (negative means tired, positive means fresh). " +
  "rampRate = how fast CTL is rising or falling (CTL points per week). " +
  "hrZoneTimes = seconds spent in each heart-rate zone, Zone 1 first. " +
  "hrLoad = heart-rate based training load of one activity.";

// Fields may be missing in intervals.icu data, so most are nullable/optional.
const num = z.number().nullable().optional();
const activitySchema = z.object({
  date: z.string().nullable().optional().describe("Local date, YYYY-MM-DD"),
  name: z.string().nullable().optional(),
  type: z.string().nullable().optional().describe("e.g. Run, Ride"),
  movingTimeSecs: num.describe("seconds"),
  distanceMetres: num.describe("metres"),
  avgHR: num.describe("bpm"),
  hrLoad: num,
  eftp: num.describe("W"),
  calories: num.describe("kcal"),
  elevationGain: num.describe("metres"),
  hrZoneTimes: z.array(z.number()).nullable().optional().describe("seconds per HR zone, Zone 1 first"),
});

export const snapshotOutput = {
  date: z.string().describe("Today, YYYY-MM-DD (athlete's timezone)"),
  wellness: z.object({
    weight: num.describe("kg"),
    restingHR: num.describe("bpm"),
    hrv: num.describe("ms"),
    steps: num,
    sleepSecs: num.describe("seconds"),
  }),
  fitness: z.object({
    ctl: num.describe("fitness"),
    atl: num.describe("fatigue"),
    rampRate: num,
  }),
  recentActivities: z.array(activitySchema).describe("Last 14 days of activities, newest first"),
};

export const latestOutput = {
  activity: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe("The most recent activity in the last 14 days, as returned by intervals.icu; null if none"),
};

export const listOutput = {
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  count: z.number(),
  activities: z.array(activitySchema).describe("Newest first"),
};

export const listInput = {
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_DAYS)
    .default(DEFAULT_DAYS)
    .describe(`How many days back to look (default ${DEFAULT_DAYS}, max ${MAX_DAYS})`),
};

const point = z.object({ date: z.string(), value: z.number().nullable() });
const metricTrend = z.object({
  series: z.array(point).describe("Daily values, oldest first; null = no data that day"),
  rolling7: z.array(point).optional().describe("7-day rolling average (only weight, hrv, restingHR, sleepSecs)"),
  current: z.number().nullable().describe("Latest value"),
  avg7: z.number().nullable().describe("Latest 7-day average"),
  change7d: z.number().nullable().describe("Change over 7 days, same unit as the metric"),
  change28d: z.number().nullable().describe("Change over 28 days, same unit as the metric"),
  direction: z.enum(["up", "down", "flat"]).nullable().describe("28-day direction; flat = within the metric's threshold"),
});

export const trendsInput = {
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_TREND_DAYS)
    .optional()
    .describe(`How many days back to look (default ${DEFAULT_TREND_DAYS}, max ${MAX_TREND_DAYS})`),
  metrics: z.array(z.enum(METRICS)).optional().describe("Which metrics to return (default: all)"),
};

export const trendsOutput = {
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  metrics: z.record(z.string(), metricTrend).describe("One entry per requested metric"),
};

export const toolDescriptions = {
  get_snapshot:
    "Today's fitness (CTL, ATL, rampRate), wellness (weight, resting HR, HRV, steps, sleep) " +
    "and the last 14 days of activities, from intervals.icu. " + GLOSSARY,
  get_latest_activity:
    "The most recent activity from the last 14 days, as the raw intervals.icu record (field names are intervals.icu's own). " +
    GLOSSARY,
  list_activities:
    `List activities for the last N days (default ${DEFAULT_DAYS}, max ${MAX_DAYS}), newest first. ` +
    GLOSSARY,
  get_trends:
    `Direction of travel over the last N days (default ${DEFAULT_TREND_DAYS}, max ${MAX_TREND_DAYS}) for the chosen metrics (default: all). ` +
    "Metrics: weight (kg), hrv (ms), restingHR (bpm), sleepSecs (seconds), eftp (W, estimated FTP), " +
    "ctl (fitness), atl (fatigue), form (CTL - ATL, so negative = tired, positive = fresh). " +
    "weight, hrv, restingHR and sleepSecs are noisy, so they also include rolling7 (a 7-day rolling average; needs at least 4 days of data) next to the raw daily series. " +
    "ctl and atl are already smoothed by intervals.icu (42-day and 7-day weighting), so they are raw daily values with no extra smoothing. " +
    "eftp is a step series: it only changes occasionally, so days without a new value repeat the last known one. " +
    "Missing days are null, never 0. " +
    "Per metric: current (latest value), avg7 (latest 7-day average), change7d and change28d (current vs 7 / 28 days earlier; for the noisy metrics this compares 7-day averages), " +
    "and direction: up, down or flat, based on change28d. flat means the change is inside a small per-metric threshold " +
    "(weight 0.5 kg, hrv 3 ms, restingHR 2 bpm, sleepSecs 20 minutes, eftp 2%, ctl 3, atl 5, form 5), so it is not a real trend. " +
    "direction is null when there is not enough data. " + GLOSSARY,
};

// Wrap a result as an MCP tool response: structured data plus the same JSON as text.
// The JSON round-trip drops undefined fields so the output matches the schema.
function ok(data: object) {
  const structuredContent = JSON.parse(JSON.stringify(data));
  return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

// Turn a thrown error into an MCP tool error (instead of crashing the request).
function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
}

export async function snapshotTool(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  try {
    return ok(await getSnapshot(env, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}

export async function latestActivityTool(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  try {
    const latest = await getLatest(env, now, fetchFn);
    return ok({ activity: latest ?? null });
  } catch (err) {
    return fail(err);
  }
}

export async function listActivitiesTool(
  env: IntervalsEnv,
  args: { days?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    const days = Math.min(Math.max(Math.floor(args.days ?? DEFAULT_DAYS), 1), MAX_DAYS);
    const to = todayFor(env, now);
    const from = shiftDate(to, -days);
    const data = await getActivities(env, from, to, fetchFn);
    if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
    return ok({ days, from, to, count: data.length, activities: sortNewestFirst(data).map(mapActivity) });
  } catch (err) {
    return fail(err);
  }
}

export async function trendsTool(
  env: IntervalsEnv,
  args: { days?: number; metrics?: string[] },
  fetchFn?: FetchFn,
  now: Date = new Date(),
  cache?: Parameters<typeof getTrends>[4],
) {
  try {
    return ok(await getTrends(env, args, now, fetchFn, cache));
  } catch (err) {
    return fail(err);
  }
}
