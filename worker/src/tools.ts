// The three MCP tools: schemas, descriptions and handler functions.
// Handlers are plain functions (env in, result out) so tests can call them without an MCP connection.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv, getActivities, shiftDate, todayFor } from "./intervals";
import { buildSnapshot, getLatest, mapActivity, sortNewestFirst } from "./snapshot";
import { stripEmpty } from "./clean";
import { loadOf, sourceOf, splitDuplicates } from "./duplicates";
import { asOf, toLocalTimestamp } from "./time";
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

// Fields may be missing in intervals.icu data. Tool output leaves empty fields out entirely
// (see stripEmpty in clean.ts), so they are optional here, never null.
const num = z.number().optional();
// Every tool response carries this (spec Principle 4).
const AS_OF = z.string().describe("When this response was produced: ISO 8601 local time with offset, e.g. 2026-11-30T21:40:00+00:00 (+01:00 in summer)");
const activitySchema = z.object({
  date: z.string().optional().describe("Local date, YYYY-MM-DD"),
  startLocal: z.string().optional().describe("Start time, local (athlete's timezone), e.g. 2026-06-14T07:30:00"),
  name: z.string().optional(),
  type: z.string().optional().describe("e.g. Run, Ride"),
  movingTimeSecs: num.describe("seconds"),
  distanceMetres: num.describe("metres"),
  avgHR: num.describe("bpm"),
  hrLoad: num,
  eftp: num.describe("W"),
  calories: num.describe("kcal"),
  elevationGain: num.describe("metres"),
  hrZoneTimes: z.array(z.number()).optional().describe("seconds per HR zone, Zone 1 first"),
});

export const snapshotOutput = {
  as_of: AS_OF,
  date: z.string().describe("Today, YYYY-MM-DD (athlete's timezone)"),
  last_activity_sync: z.string().optional().describe(
    "When activity data last arrived from intervals.icu (local time). PROXY if sync_source.activity says so: " +
    "then it is the start time of the newest activity, not a real sync time. Omitted if there are no activities.",
  ),
  last_wellness_sync: z.string().optional().describe(
    "When wellness data (weight, HRV, sleep...) last arrived from intervals.icu (local time). PROXY if " +
    "sync_source.wellness says so: then it is just the date of the newest wellness record with data. Omitted if none.",
  ),
  sync_source: z.object({
    activity: z.string().optional().describe("intervals.icu field the activity time came from; '(proxy...)' = fallback"),
    wellness: z.string().optional().describe("intervals.icu field the wellness time came from; '(proxy...)' = fallback"),
  }).optional().describe("Which intervals.icu fields the two sync times came from, so a proxy is never mistaken for a real sync time"),
  wellness: z.object({
    weight: num.describe("kg"),
    restingHR: num.describe("bpm"),
    hrv: num.describe("ms"),
    steps: num,
    sleepSecs: num.describe("seconds"),
  }).optional().describe("Omitted if there is no wellness data"),
  fitness: z.object({
    ctl: num.describe("fitness"),
    atl: num.describe("fatigue"),
    rampRate: num,
  }).optional().describe("Omitted if there is no fitness data"),
  recentActivities: z.array(activitySchema).describe("Last 14 days of activities, newest first, probable duplicates left out; [] if none"),
  possible_duplicates: z.array(z.object({
    id: z.union([z.string(), z.number()]).optional(),
    name: z.string().optional(),
    date: z.string().optional().describe("Local date, YYYY-MM-DD"),
    source: z.string().optional().describe("Recording app, e.g. HealthFit"),
    load: num.describe("Training load this duplicate adds in intervals.icu"),
    duplicate_of: z.union([z.string(), z.number()]).optional().describe("id of the activity it copies"),
  })).describe("Activities flagged as probable duplicates (never deleted); [] if none"),
  duplicate_load_7d: z.number().describe("Total load of possible_duplicates in the last 7 days (today and the 6 days before); 0 if none"),
};

export const latestOutput = {
  as_of: AS_OF,
  activity: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "The most recent activity in the last 14 days, as returned by intervals.icu with empty fields removed " +
      "and timestamps converted to local time with offset; omitted if there is none",
    ),
};

export const listOutput = {
  as_of: AS_OF,
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  count: z.number(),
  duplicates_excluded: z.number().describe("How many probable duplicates were left out (0 when include_duplicates is true)"),
  activities: z.array(activitySchema).describe("Newest first; [] if none"),
};

export const listInput = {
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_DAYS)
    .default(DEFAULT_DAYS)
    .describe(`How many days back to look (default ${DEFAULT_DAYS}, max ${MAX_DAYS})`),
  include_duplicates: z.boolean().optional().describe("true = also list probable duplicates (default false: they are left out)"),
};

const point = z.object({ date: z.string(), value: z.number().optional() });
const metricTrend = z.object({
  series: z.array(point).describe("Daily values, oldest first; a day with no data has no `value`"),
  rolling7: z.array(point).optional().describe("7-day rolling average (only weight, hrv, restingHR, sleepSecs)"),
  current: z.number().optional().describe("Latest value; omitted if no data"),
  avg7: z.number().optional().describe("Latest 7-day average"),
  change7d: z.number().optional().describe("Change over 7 days, same unit as the metric"),
  change28d: z.number().optional().describe("Change over 28 days, same unit as the metric"),
  direction: z.enum(["up", "down", "flat"]).optional().describe("28-day direction; flat = within the metric's threshold; omitted if not enough data"),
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
  as_of: AS_OF,
  days: z.number(),
  from: z.string().describe("YYYY-MM-DD"),
  to: z.string().describe("YYYY-MM-DD"),
  metrics: z.record(z.string(), metricTrend).describe("One entry per requested metric"),
};

export const toolDescriptions = {
  get_snapshot:
    "Today's fitness (CTL, ATL, rampRate), wellness (weight, resting HR, HRV, steps, sleep) " +
    "and the last 14 days of activities, from intervals.icu, plus last_activity_sync / last_wellness_sync (data freshness; " +
    "sync_source says whether each is a real sync time or a proxy). Every tool response has as_of (local time). " +
    "Probable duplicate activities (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out of recentActivities and listed in " +
    "possible_duplicates with the load each adds; duplicate_load_7d is their total load over the last 7 days. " +
    "LIMITATION: CTL, ATL and form come from intervals.icu and STILL INCLUDE duplicate load, so fatigue can look inflated by about duplicate_load_7d. " +
    "The fix is to delete the duplicate in intervals.icu; nothing is deleted automatically. " + GLOSSARY,
  get_latest_activity:
    "The most recent activity from the last 14 days, as the raw intervals.icu record (field names are intervals.icu's own). " +
    GLOSSARY,
  list_activities:
    `List activities for the last N days (default ${DEFAULT_DAYS}, max ${MAX_DAYS}), newest first. ` +
    "Probable duplicates (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out unless include_duplicates is true. " +
    GLOSSARY,
  get_trends:
    `Direction of travel over the last N days (default ${DEFAULT_TREND_DAYS}, max ${MAX_TREND_DAYS}) for the chosen metrics (default: all). ` +
    "Metrics: weight (kg), hrv (ms), restingHR (bpm), sleepSecs (seconds), eftp (W, estimated FTP), " +
    "ctl (fitness), atl (fatigue), form (CTL - ATL, so negative = tired, positive = fresh). " +
    "weight, hrv, restingHR and sleepSecs are noisy, so they also include rolling7 (a 7-day rolling average; needs at least 4 days of data) next to the raw daily series. " +
    "ctl and atl are already smoothed by intervals.icu (42-day and 7-day weighting), so they are raw daily values with no extra smoothing. " +
    "eftp is a step series: it only changes occasionally, so days without a new value repeat the last known one. " +
    "A day with no data has no value (never 0). " +
    "Per metric: current (latest value), avg7 (latest 7-day average), change7d and change28d (current vs 7 / 28 days earlier; for the noisy metrics this compares 7-day averages), " +
    "and direction: up, down or flat, based on change28d. flat means the change is inside a small per-metric threshold " +
    "(weight 0.5 kg, hrv 3 ms, restingHR 2 bpm, sleepSecs 20 minutes, eftp 2%, ctl 3, atl 5, form 5), so it is not a real trend. " +
    "direction is omitted when there is not enough data. Empty fields are left out of all tool output. " + GLOSSARY,
};

// Arrays that stay as [] when empty: "none" is a real answer for these lists.
const KEEP_EMPTY = new Set(["recentActivities", "activities", "series", "possible_duplicates"]);

// Wrap a result as an MCP tool response: structured data plus the same JSON as text.
// Adds as_of (local time) and strips empty fields with the one shared helper (clean.ts).
// stripEmpty also does the JSON round-trip's job: no undefined fields reach the output.
function ok(env: IntervalsEnv, now: Date, data: object) {
  const structuredContent = stripEmpty({ as_of: asOf(now, env.TIMEZONE), ...data }, KEEP_EMPTY) as Record<string, unknown>;
  return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

// Timestamps in a raw intervals.icu activity that are UTC and get converted to local time.
// ASSUMPTION: these names exist on activity records (check against real data). start_date_local is
// already local so it is left alone. Unlisted fields pass through untouched.
const UTC_ACTIVITY_TIMESTAMPS = ["start_date", "icu_sync_date", "analyzed", "updated", "created"];

function localiseRawActivity(a: any, env: IntervalsEnv) {
  const out = { ...a };
  for (const f of UTC_ACTIVITY_TIMESTAMPS) if (f in out) out[f] = toLocalTimestamp(out[f], env.TIMEZONE);
  return out;
}

// Tool view of an activity: the shared page mapping plus the local start time (the page JSON doesn't show it).
const toolActivity = (a: any) => ({ ...mapActivity(a), startLocal: a.start_date_local });

// Turn a thrown error into an MCP tool error (instead of crashing the request).
function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
}

export async function snapshotTool(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  try {
    const { snapshot, rawActivities, sync } = await buildSnapshot(env, now, fetchFn);
    // Duplicates are hidden here (tool layer only; the page's ?mode=snapshot JSON is unchanged).
    const { kept, duplicates } = splitDuplicates(rawActivities);
    const possible_duplicates = duplicates.map(({ activity: a, original }) => ({
      id: a.id, name: a.name, date: a.start_date_local?.split("T")[0], source: sourceOf(a), load: loadOf(a), duplicate_of: original.id,
    }));
    // Last 7 days = today and the 6 days before, by local date.
    const since = shiftDate(snapshot.date, -6);
    const duplicate_load_7d = possible_duplicates.reduce((t, d) => (d.date && d.date >= since ? t + (d.load ?? 0) : t), 0);
    return ok(env, now, {
      ...snapshot,
      recentActivities: kept.map(toolActivity),
      possible_duplicates,
      duplicate_load_7d,
      // Real sync stamps are UTC and get converted. Proxy values (start_date_local, a plain date) are already local.
      last_activity_sync: sync.sync_source.activity?.includes("proxy")
        ? sync.last_activity_sync
        : toLocalTimestamp(sync.last_activity_sync, env.TIMEZONE),
      last_wellness_sync: toLocalTimestamp(sync.last_wellness_sync, env.TIMEZONE),
      sync_source: sync.sync_source,
    });
  } catch (err) {
    return fail(err);
  }
}

export async function latestActivityTool(env: IntervalsEnv, fetchFn?: FetchFn, now: Date = new Date()) {
  try {
    const latest = await getLatest(env, now, fetchFn);
    return ok(env, now, { activity: latest ? localiseRawActivity(latest, env) : undefined });
  } catch (err) {
    return fail(err);
  }
}

export async function listActivitiesTool(
  env: IntervalsEnv,
  args: { days?: number; include_duplicates?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    const days = Math.min(Math.max(Math.floor(args.days ?? DEFAULT_DAYS), 1), MAX_DAYS);
    const to = todayFor(env, now);
    const from = shiftDate(to, -days);
    const data = await getActivities(env, from, to, fetchFn);
    if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
    const { kept, duplicates } = args.include_duplicates ? { kept: data, duplicates: [] } : splitDuplicates(data);
    return ok(env, now, {
      days, from, to, count: kept.length, duplicates_excluded: duplicates.length,
      activities: sortNewestFirst(kept).map(toolActivity),
    });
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
    return ok(env, now, await getTrends(env, args, now, fetchFn, cache));
  } catch (err) {
    return fail(err);
  }
}
