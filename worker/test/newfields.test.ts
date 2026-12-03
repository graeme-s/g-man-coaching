// Fields the dashboard used to guess: activity id / is_race, weekly total_load, form bands, thresholds, timezone.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { listActivitiesTool, listOutput, snapshotOutput, snapshotTool, weeklyOutput, weeklyTool } from "../src/tools";
import { LIST_ACTIVITY_FIELDS } from "../src/readtools/list";
import { formBands } from "../src/form";
import { computeReadiness } from "../src/readiness";
import { shiftDate } from "../src/intervals";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z"); // Monday, GMT
const act = (id: string, name: string, type: string, local: string, extra: any = {}) => ({
  id, name, type, start_date_local: local, moving_time: 3600, elapsed_time: 3700, ...extra,
});

describe("activity rows: id and is_race", () => {
  const acts = [
    act("i1", "Zwift Racing League - Stage 3", "VirtualRide", "2026-11-29T09:00:00"),
    act("i2", "Easy spin", "Ride", "2026-11-28T09:00:00"),
    act("i3", "Race: Park 5k", "Run", "2026-11-27T09:00:00"),
  ];
  it("list_activities carries the intervals.icu id (asked for in fields) and is_race true/false", async () => {
    const urls: string[] = [];
    const f = async (u: string) => { urls.push(u); return new Response(JSON.stringify(acts)); };
    const res: any = await listActivitiesTool(env, { days: 7 }, f, NOW);
    expect(() => z.object(listOutput).parse(res.structuredContent)).not.toThrow();
    expect(LIST_ACTIVITY_FIELDS).toContain("id");
    expect(decodeURIComponent(urls[0])).toMatch(/fields=[^&]*\bid\b/);
    const rows = res.structuredContent.activities;
    expect(rows.map((r: any) => [r.id, r.is_race])).toEqual([["i1", true], ["i2", false], ["i3", true]]);
  });
  it("get_snapshot recentActivities carries id and is_race", async () => {
    const f = async (u: string) => new Response(JSON.stringify(u.includes("/activities") ? acts : []));
    const res: any = await snapshotTool(env, f, NOW);
    expect(() => z.object(snapshotOutput).parse(res.structuredContent)).not.toThrow();
    expect(res.structuredContent.recentActivities.map((r: any) => [r.id, r.is_race])).toEqual([["i1", true], ["i2", false], ["i3", true]]);
  });
  it("a numeric id is given as a string", async () => {
    const f = async () => new Response(JSON.stringify([act(12345 as any, "x", "Run", "2026-11-29T09:00:00")]));
    const res: any = await listActivitiesTool(env, {}, f, NOW);
    expect(res.structuredContent.activities[0].id).toBe("12345");
  });
});

describe("weeks[].total_load", () => {
  it("sums load over all non-duplicate activities, walks included, rounded to a whole number", async () => {
    const acts = [
      act("a", "Ride", "VirtualRide", "2026-11-30T08:00:00", { icu_training_load: 60.4 }),
      act("b", "Walk", "Walk", "2026-11-30T12:00:00", { icu_training_load: 10.4 }),
      // a HealthFit copy of the ride (same start, same type family): a duplicate, left out
      act("c", "Ride", "Ride", "2026-11-30T08:00:30", { icu_training_load: 99, source: "HEALTHFIT" }),
      act("d", "Run", "Run", "2026-11-23T08:00:00", { icu_training_load: 40 }),
    ];
    const f = async () => new Response(JSON.stringify(acts));
    const res: any = await weeklyTool(env, { weeks: 2 }, f, NOW);
    expect(() => z.object(weeklyOutput).parse(res.structuredContent)).not.toThrow();
    const [prev, cur] = res.structuredContent.weeks;
    expect(prev.total_load).toBe(40);
    expect(cur.total_load).toBe(71); // 60.4 + 10.4 = 70.8
    expect(cur.by_sport.ride.load).toBe(60.4); // sessions only: the walk is not in here
  });
  it("is 0 for an empty week", async () => {
    const f = async () => new Response("[]");
    const res: any = await weeklyTool(env, { weeks: 1 }, f, NOW);
    expect(res.structuredContent.weeks[0].total_load).toBe(0);
  });
});

describe("readiness.form.bands", () => {
  it("lists every zone highest first, with open ends as null", () => {
    expect(formBands()).toEqual([
      { zone: "transition", from: 20, to: null },
      { zone: "fresh", from: 5, to: 20 },
      { zone: "grey", from: -10, to: 5 },
      { zone: "optimal", from: -30, to: -10 },
      { zone: "high_risk", from: null, to: -30 },
    ]);
  });
  const today = "2026-06-15";
  const days = Array.from({ length: 60 }, (_, i) => ({ id: shiftDate(today, i - 59), ctl: 50, atl: 60, hrv: 60, restingHR: 50, sleepSecs: 25200 }));
  it("is the same in percent and absolute mode (the units follow `mode`)", () => {
    for (const mode of ["percent", "absolute"] as const) {
      const f = computeReadiness(days, today, mode).form;
      expect(f.mode).toBe(mode);
      expect(f.bands).toEqual(formBands());
    }
  });
  it("reaches the tool output with the nulls kept", async () => {
    const recs = Array.from({ length: 60 }, (_, i) => ({ id: shiftDate("2026-11-30", i - 59), ctl: 50, atl: 60 }));
    const f = async (u: string) => new Response(JSON.stringify(u.includes("/wellness?") ? recs : u.includes("/wellness/") ? recs[59] : []));
    const res: any = await snapshotTool({ ...env, FORM_BAND_MODE: "absolute" }, f, NOW);
    expect(() => z.object(snapshotOutput).parse(res.structuredContent)).not.toThrow();
    const bands = res.structuredContent.readiness.form.bands;
    expect(bands[0]).toEqual({ zone: "transition", from: 20, to: null });
    expect(bands[4]).toEqual({ zone: "high_risk", from: null, to: -30 });
    expect(JSON.parse(res.content[0].text).readiness.form.bands[4]).toHaveProperty("from", null);
  });
});

describe("readiness.thresholds, flags_total and timezone", () => {
  it("states the numbers the flags use", () => {
    const r = computeReadiness([], "2026-06-15");
    expect(r.thresholds).toEqual({
      rhr_up_bpm: 5, rhr_up_days: 2, short_sleep_hours: 6, form_high_risk_below: -30, pending_until: "10:00", pending_until_text: "10am",
    });
    expect(r.flags_total).toBe(4);
    expect(r.restingHR.dates).toHaveLength(r.thresholds.rhr_up_days);
  });
  it("get_snapshot carries thresholds, flags_total and the athlete's timezone", async () => {
    const f = async () => new Response("[]");
    const res: any = await snapshotTool(env, f, NOW);
    expect(res.structuredContent.timezone).toBe("Europe/London");
    expect(res.structuredContent.readiness.thresholds.pending_until_text).toBe("10am");
    expect(res.structuredContent.readiness.flags_total).toBe(4);
    const ny: any = await snapshotTool({ ...env, TIMEZONE: "America/New_York" }, f, NOW);
    expect(ny.structuredContent.timezone).toBe("America/New_York");
  });
});
