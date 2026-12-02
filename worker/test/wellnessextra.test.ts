// Tests for the extra wellness fields and the 30-day availability report (issue #53). Fake data only.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EXTRA_WELLNESS_FIELDS, wellnessFieldsAvailable, wellnessWithFallback } from "../src/snapshot";
import { snapshotOutput, snapshotTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-12-02T14:00:00Z");
const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}`;

describe("extra wellness fields", () => {
  it("are passed through only when present; a real 0 stays, missing/null/empty are left out", () => {
    const today = { sleepScore: 81, spO2: 0, mood: null, comments: "", soreness: 3, vo2max: 55.5, injury: undefined };
    const { wellness } = wellnessWithFallback({}, "2026-12-02", today, [], NOW);
    expect(wellness.sleepScore).toBe(81);
    expect(wellness.spO2).toBe(0);
    expect(wellness.soreness).toBe(3);
    expect(wellness.vo2max).toBe(55.5);
    for (const f of ["mood", "comments", "injury", "stress", "avgSleepingHR"]) expect(f in wellness).toBe(false);
  });

  it("do not change the existing wellness fields", () => {
    const { wellness } = wellnessWithFallback({ weight: 80 }, "2026-12-02", { restingHR: 50 }, [], NOW);
    expect(Object.keys(wellness).sort()).toEqual(["hrv", "restingHR", "sleepSecs", "steps", "steps_display", "weight"].sort());
  });
});

describe("wellness_fields_available", () => {
  const records = [
    { id: day(5), mood: 4, comments: "ok" },
    { id: day(6), mood: 3, comments: "" },
    { id: day(7), mood: null, vo2max: 0 },
    { id: "2026-10-01", mood: 5 },       // older than 30 days: ignored
    { id: "2026-12-02", sleepScore: 70 }, // today: counted
  ];

  it("counts days with data per field over the last 30 days, missing is not zero-filled data", () => {
    const r = wellnessFieldsAvailable(records, "2026-12-02");
    expect(r).toMatchObject({ window_days: 30, from: "2026-11-03", to: "2026-12-02", days_with_record: 4 });
    expect(r.days_with_data.mood).toBe(2);
    expect(r.days_with_data.comments).toBe(1);
    expect(r.days_with_data.vo2max).toBe(1); // a recorded 0 is data
    expect(r.days_with_data.sleepScore).toBe(1);
    expect(r.days_with_data.spO2).toBe(0);
    expect(Object.keys(r.days_with_data).sort()).toEqual([...EXTRA_WELLNESS_FIELDS].sort());
  });

  it("window edges: today minus 29 is in, minus 30 is out", () => {
    const r = wellnessFieldsAvailable([{ id: "2026-11-03", mood: 1 }, { id: "2026-11-02", mood: 1 }], "2026-12-02");
    expect(r.days_with_data.mood).toBe(1);
  });

  it("counts one day once even if repeated", () => {
    expect(wellnessFieldsAvailable([{ id: day(5), mood: 1 }, { id: day(5), mood: 2 }], "2026-12-02").days_with_data.mood).toBe(1);
  });
});

describe("get_snapshot with extra wellness", () => {
  it("adds the fields and the report from the existing 60-day call (no extra request)", async () => {
    const urls: string[] = [];
    const fn = async (url: string) => {
      urls.push(url);
      if (url.includes("/events?")) return new Response("[]");
      if (url.includes("/wellness/")) return new Response(JSON.stringify({ id: "2026-12-02", sleepScore: 77, mood: 4, comments: "feeling good" }));
      if (url.includes("/wellness?")) return new Response(JSON.stringify([{ id: day(30), mood: 2 }, { id: "2026-12-02", sleepScore: 77, mood: 4 }]));
      if (url.includes("/sport-settings")) return new Response("[]");
      return new Response("[]");
    };
    const res: any = await snapshotTool(env, fn, NOW);
    expect(res.isError).toBeUndefined();
    const s = res.structuredContent;
    expect(s.wellness).toMatchObject({ sleepScore: 77, mood: 4, comments: "feeling good" });
    expect("spO2" in s.wellness).toBe(false);
    expect(s.wellness_fields_available.days_with_data).toMatchObject({ mood: 2, sleepScore: 1, spO2: 0 });
    expect(() => z.object(snapshotOutput).parse(s)).not.toThrow();
    // Wellness ranges: exactly the 14-day and 60-day ones that were already made.
    expect(urls.filter((u) => u.includes("/wellness?"))).toHaveLength(2);
  });
});
