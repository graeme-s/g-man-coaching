// The get_calendar tool: its input and output schemas, description and handler.
import { z } from "zod";
import { type FetchFn, type IntervalsEnv } from "../intervals";
import { DEFAULT_DAYS_AHEAD, DEFAULT_DAYS_BACK, MAX_DAYS_AHEAD, MAX_DAYS_BACK, getCalendar } from "../calendar";
import { AS_OF, GLOSSARY_POINTER } from "./schemas";
import { ok, fail } from "./shared";

export const calendarInput = {
  days_back: z.number().int().min(0).max(MAX_DAYS_BACK).optional().describe(`Days before today to include (default ${DEFAULT_DAYS_BACK}, max ${MAX_DAYS_BACK})`),
  days_ahead: z.number().int().min(0).max(MAX_DAYS_AHEAD).optional().describe(`Days after today to include (default ${DEFAULT_DAYS_AHEAD}, max ${MAX_DAYS_AHEAD})`),
};
export const calendarOutput = {
  as_of: AS_OF,
  from: z.string().describe("YYYY-MM-DD, athlete local date"),
  to: z.string().describe("YYYY-MM-DD, athlete local date"),
  days_back: z.number(), days_ahead: z.number(),
  count: z.number().optional(),
  events: z.array(z.object({
    id: z.union([z.string(), z.number()]).optional(),
    uid: z.string().optional().describe("intervals.icu's own opaque id (a UUID it assigns itself). Never use it to recognise our entries"),
    external_id: z.string().optional().describe("Starts with `gman-` for entries this connector created"),
    key: z.string().optional().describe("Same as external_id: the identity of an entry this connector created (`gman-...`)"),
    category: z.enum(["RACE_A", "RACE_B", "RACE_C", "SICK", "INJURED", "HOLIDAY", "NOTE"]),
    start_date_local: z.string().describe("Local date-time; the date is the first 10 characters"),
    end_date_local: z.string().optional().describe("Only on multi-day entries"),
    name: z.string().optional(),
    description: z.string().optional().describe("Cut at 1000 characters"),
    type: z.string().optional().describe("Sport, for races"),
    tags: z.array(z.string()).describe("Tags on the entry; `g-man` marks entries this connector created"),
    gman_owned: z.boolean().describe("true when external_id starts with `gman-` AND the tag `g-man` is present (the uid is ignored): the connector may change these; every other entry belongs to the athlete"),
  })).optional().describe("Oldest first; [] means the calendar is empty for these dates. Omitted when calendar_unavailable"),
  calendar_unavailable: z.boolean().optional().describe("true = intervals.icu could not be read; an absent `events` does NOT mean an empty calendar"),
};

// What the client reads about this tool, with dates in the athlete's timezone.
export const calendarDescription = (tz: string) =>
  `The athlete's intervals.icu calendar context: races (RACE_A = main goal, RACE_B, RACE_C), illness (SICK), injury (INJURED), holidays (HOLIDAY) and notes (NOTE), from days_back days ago (default ${DEFAULT_DAYS_BACK}) to days_ahead days ahead (default ${DEFAULT_DAYS_AHEAD}), ${tz} dates. ` +
  "Use it before planning or judging load: a holiday, illness or injury explains a gap or a low week, and a race sets the target date (get_snapshot also gives next_race and days_to_next_race). " +
  "Each event has id, uid (intervals.icu's own opaque id, never relied on), external_id and its copy `key`, start_date_local, end_date_local (EXCLUSIVE: the entry ends at the start of that day, so 2026-09-20T00:00:00 means it covers up to and including 19 Sep; intervals.icu also adds it to single-day entries as start + 1 day), last_day (the last day the entry covers, YYYY-MM-DD = end_date_local minus 1 day; present whenever end_date_local is: tell the athlete this date, never end_date_local), category, name, description, type, tags and gman_owned (true for entries created by this connector: key / external_id starting `gman-` AND tag `g-man`; everything else is the athlete's own and must not be changed). " +
  "Planned workouts and training-plan entries are never included. `events: []` means nothing is on the calendar for those dates; `calendar_unavailable: true` means it could not be read (say so, do not assume it is empty). " + GLOSSARY_POINTER;

export async function calendarTool(
  env: IntervalsEnv,
  args: { days_back?: number; days_ahead?: number },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  try {
    return ok(env, now, await getCalendar(env, args, now, fetchFn));
  } catch (err) {
    return fail(err);
  }
}
