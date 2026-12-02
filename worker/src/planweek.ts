// WEEKLY PLAN: shared week and key helpers, and the read of the planned sessions (issue #56, group "plan").
// Used by the write tools (planwrite.ts), by the write guard (writes.ts) and by get_weekly_summary (weekly.ts).
// Pure date maths plus ONE read-only GET; nothing here writes.
//
// THE WEEK: the current ISO week, Monday to Sunday, in the athlete's timezone (Europe/London). The label is
// "<year>W<week>", e.g. 2026W49 (the ISO year, so the first days of January can belong to the old year's week 52/53).
//
// THE KEY of a planned session: gman-<ISO week>-<day>-<slug>, e.g. gman-2026W49-thu-ftp-test. It is sent as external_id
// (never as uid: Intervals replaces a uid with its own UUID, CONFIRMED live 2 Dec 2026). The tag "g-man" is added too.
// The key says which week and day the session belongs to, so a key from another week can be recognised and refused
// without any lookup.
//
// ASSUMPTIONS TABLE (names from the OpenAPI Event schema; none seen in a live response yet)
//   - listEvents `category=WORKOUT,NOTE` filters by category (the calendar read uses the same parameter).
//   - Each event in the list has `external_id`, `tags`, `category`, `type`, `start_date_local`, `name`, `description`, `moving_time`, `indoor`, `id`.
//     CONFIRMED live (2 Dec 2026, calendar events): external_id and tags are kept as sent; uid is replaced by Intervals' own UUID.
//     If a list answer left out `external_id` or `tags`, planned sessions would not be recognised: they would simply not show as planned.
import { type FetchFn, type IntervalsEnv, intervalsGet, shiftDate, todayFor, weekStartOf } from "./intervals";
import { GMAN_PREFIX, isGmanOwned } from "./calendar";

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];

// Planned sessions are never in the past by more than the current week, and never more than two a day (14 a week).
export const MAX_SESSIONS = 14;
export const PLAN_CATEGORIES = ["WORKOUT", "NOTE"] as const;

// 2026-12-03 (a Thursday) -> "2026W49". Takes the Monday of the week.
export function isoWeekLabel(monday: string): string {
  const thursday = shiftDate(monday, 3); // the Thursday decides the ISO year
  const year = Number(thursday.slice(0, 4));
  const jan1 = Date.parse(`${year}-01-01T00:00:00Z`);
  const dayOfYear = Math.round((Date.parse(`${thursday}T00:00:00Z`) - jan1) / 86_400_000) + 1;
  return `${year}W${String(Math.floor((dayOfYear - 1) / 7) + 1).padStart(2, "0")}`;
}

// The Monday of a label like "2026W49" (also accepts "2026-W49"), or undefined when it is not a real week.
export function weekMonday(label: string): string | undefined {
  const m = /^(\d{4})-?W(\d{2})$/i.exec(label.trim());
  if (!m) return undefined;
  const monday = shiftDate(weekStartOf(`${m[1]}-01-04`), 7 * (Number(m[2]) - 1)); // 4 January is always in week 1
  return isoWeekLabel(monday) === `${m[1]}W${m[2]}` ? monday : undefined;
}

export interface PlanWeek { label: string; monday: string; sunday: string; today: string }

// The current week in the athlete's timezone.
export function currentWeek(env: IntervalsEnv, now: Date): PlanWeek {
  const today = todayFor(env, now);
  const monday = weekStartOf(today);
  return { label: isoWeekLabel(monday), monday, sunday: shiftDate(monday, 6), today };
}

export const dayOf = (date: string): Day => DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
export const dateOfDay = (monday: string, day: Day) => shiftDate(monday, DAYS.indexOf(day));

export const planKey = (label: string, day: Day, slug: string) => `${GMAN_PREFIX}${label}-${day}-${slug}`;

// The exact shape of a plan key (the week label keeps its capital W, as in gman-2026W49-thu-ftp-test).
export const PLAN_KEY = /^gman-(\d{4}W\d{2})-(mon|tue|wed|thu|fri|sat|sun)-([a-z0-9][a-z0-9-]{0,39})$/;

export function parsePlanKey(key: unknown): { week: string; day: Day; slug: string; date: string } | undefined {
  const m = typeof key === "string" ? PLAN_KEY.exec(key) : null;
  const monday = m ? weekMonday(m[1]) : undefined;
  if (!m || !monday) return undefined;
  return { week: m[1], day: m[2] as Day, slug: m[3], date: dateOfDay(monday, m[2] as Day) };
}

// All WORKOUT and NOTE events of one week whose external_id has the plan shape (owned or not: the caller checks ownership).
// THROWS if the read fails; callers turn that into a refusal (writes) or a `planned_unavailable` flag (the summary).
export async function listWeekPlanEvents(env: IntervalsEnv, week: PlanWeek, fetchFn?: FetchFn): Promise<any[]> {
  const data = await intervalsGet(env, `events?oldest=${week.monday}&newest=${week.sunday}&category=${PLAN_CATEGORIES.join(",")}`, fetchFn);
  if (!Array.isArray(data)) throw new Error("Unexpected response from intervals.icu");
  return data.filter((e: any) => parsePlanKey(e?.external_id)?.week === week.label);
}

// Only the sessions the Worker owns (external_id prefix AND tag), oldest first.
export const ownedPlanEvents = (events: any[]) =>
  events.filter(isGmanOwned).sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)) || String(a.external_id).localeCompare(String(b.external_id)));
