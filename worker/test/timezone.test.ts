// The one timezone rule: unset or empty TIMEZONE means the default; a set value is used.
import { describe, expect, it } from "vitest";
import { type IntervalsEnv, DEFAULT_TIMEZONE, resolveTimezone, timezoneOf, todayFor } from "../src/intervals";
import { buildToolDescriptions } from "../src/tools";

const base: IntervalsEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i1" };

describe("timezone rule", () => {
  it("unset or empty means the default", () => {
    expect(timezoneOf(base)).toBe(DEFAULT_TIMEZONE);
    expect(timezoneOf({ ...base, TIMEZONE: "" })).toBe(DEFAULT_TIMEZONE);
    expect(resolveTimezone(undefined)).toBe(DEFAULT_TIMEZONE);
    expect(resolveTimezone("")).toBe(DEFAULT_TIMEZONE);
  });
  it("a set value is used", () => {
    expect(timezoneOf({ ...base, TIMEZONE: "Australia/Sydney" })).toBe("Australia/Sydney");
  });
  it("todayFor follows the rule", () => {
    const now = new Date("2026-06-14T23:30:00Z"); // London is already the 15th; New York is still the 14th
    expect(todayFor({ ...base, TIMEZONE: "" }, now)).toBe("2026-06-15");
    expect(todayFor({ ...base, TIMEZONE: "America/New_York" }, now)).toBe("2026-06-14");
  });
  it("tool descriptions take the resolved timezone", () => {
    expect(buildToolDescriptions(timezoneOf({ ...base, TIMEZONE: "" }))).toEqual(buildToolDescriptions(DEFAULT_TIMEZONE));
  });
});
