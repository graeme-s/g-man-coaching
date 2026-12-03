// The list_activities tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv, getActivities, shiftDate, todayFor } from "../intervals";
import { MAP_ACTIVITY_FIELDS, sortNewestFirst } from "../snapshot";
import { DUPLICATE_FIELDS, splitDuplicates } from "../duplicates";
import { AS_OF, activitySchema, GLOSSARY_POINTER } from "./schemas";
import { ok, fail, toolActivity } from "./shared";

export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 90;

// What list_activities asks intervals.icu for: the mapped summary and what duplicate detection reads (start_date_local is in both).
export const LIST_ACTIVITY_FIELDS: readonly string[] = [...new Set([...MAP_ACTIVITY_FIELDS, ...DUPLICATE_FIELDS])];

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
  type: z.union([z.string(), z.array(z.string())]).optional().describe(
    'Only this activity type, exactly as intervals.icu names it, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; or a list of types',
  ),
  include_duplicates: z.boolean().optional().describe("true = also list probable duplicates (default false: they are left out)"),
};

// What the client reads about this tool.
export const listActivitiesDescription = () =>
  `List activities for the last N days (default ${DEFAULT_DAYS}, max ${MAX_DAYS}), newest first. ` +
  "Probable duplicates (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out unless include_duplicates is true. " +
  'Optional `type` keeps only that intervals.icu activity type (exact name, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; a list of types also works). ' +
  GLOSSARY_POINTER;

export async function listActivitiesTool(
  env: IntervalsEnv,
  args: { days?: number; type?: string | string[]; include_duplicates?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    const days = Math.min(Math.max(Math.floor(args.days ?? DEFAULT_DAYS), 1), MAX_DAYS);
    const to = todayFor(env, now);
    const from = shiftDate(to, -days);
    const data = await getActivities(env, from, to, fetchFn, LIST_ACTIVITY_FIELDS);
    if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
    const { kept, duplicates } = args.include_duplicates ? { kept: data, duplicates: [] } : splitDuplicates(data);
    // Duplicates are found on the full list first (a copy can carry a different type), then the type filter applies.
    const wanted = (Array.isArray(args.type) ? args.type : args.type ? [args.type] : []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const shown = wanted.length ? kept.filter((a: any) => wanted.includes(String(a?.type ?? "").toLowerCase())) : kept;
    return ok(env, now, {
      days, from, to, count: shown.length, duplicates_excluded: duplicates.length,
      activities: sortNewestFirst(shown).map(toolActivity),
    });
  } catch (err) {
    return fail(err);
  }
}
