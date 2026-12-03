// Local-time helpers for MCP tool output (Europe/London by default, or the TIMEZONE var).
import { DEFAULT_TIMEZONE, resolveTimezone } from "./intervals";

// A moment as ISO 8601 text in the athlete's timezone, with the UTC offset on the end,
// e.g. 2026-11-30T21:40:00+00:00 in winter and 2026-06-15T13:00:00+01:00 in summer (BST).
export function isoWithOffset(moment: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  const secs = new Date(Math.floor(moment.getTime() / 1000) * 1000); // drop milliseconds
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(secs);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  // The local wall-clock time read as if it were UTC, minus the real UTC time = the zone's offset.
  const wallAsUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  const offsetMins = Math.round((wallAsUtc - secs.getTime()) / 60000);
  const sign = offsetMins < 0 ? "-" : "+";
  const abs = Math.abs(offsetMins);
  const p2 = (v: number) => String(v).padStart(2, "0");
  const wall = new Date(wallAsUtc).toISOString().slice(0, 19); // YYYY-MM-DDTHH:MM:SS
  return `${wall}${sign}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
}

// The `as_of` stamp on every tool response.
export const asOf = (now: Date, timeZone?: string) => isoWithOffset(now, resolveTimezone(timeZone));

// Convert a timestamp string from intervals.icu to local time with offset.
// - With a zone on the end (Z, +01:00): converted to the athlete's local time.
// - Date only, or no zone: treated as UTC (KEPT ASSUMPTION: the spec types the timestamp fields as plain text or date-time and gives no zone rule). (Fields intervals.icu
//   already gives in local time, like start_date_local, are never passed through here.)
// Anything that isn't a valid timestamp is returned unchanged.
export function toLocalTimestamp(value: unknown, timeZone?: string): unknown {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  const d = new Date(hasZone ? value : value + "Z");
  return Number.isNaN(d.getTime()) ? value : isoWithOffset(d, resolveTimezone(timeZone));
}

// The hour of day (0-23) of a moment in the athlete's timezone. Used for the midday steps cut-off.
export function localHour(moment: Date, timeZone: string = DEFAULT_TIMEZONE): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit" }).formatToParts(moment);
  return Number(parts.find((p) => p.type === "hour")!.value);
}
