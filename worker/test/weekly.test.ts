// get_weekly_summary: week boundaries, exclusions, strength threshold, streak, zone source (fake data, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { weeklyOutput, weeklyTool, toolDescriptions } from "../src/tools";
import { streakOf, weekStartOf } from "../src/weekly";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
// Monday 30 Nov 2026, GMT. Weeks: ... 16 Nov, 23 Nov, 30 Nov (in progress).
const NOW = new Date("2026-11-30T12:00:00Z");

const fetchOf = (acts: any[]) => {
  const urls: string[] = [];
  return { urls, fn: async (url: string) => { urls.push(url); return new Response(JSON.stringify(acts)); } };
};
const run = async (acts: any[], args: any = {}, now = NOW) => {
  const f = fetchOf(acts);
  const res: any = await weeklyTool(env, args, f.fn, now);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(weeklyOutput).parse(res.structuredContent)).not.toThrow();
  return { sc: res.structuredContent, urls: f.urls };
};
const act = (id: string, type: string, local: string, extra: any = {}) => ({
  id, type, name: id, start_date_local: local, moving_time: 3600, elapsed_time: 3700, ...extra,
});
const OUT = ["time", "heartrate", "latlng"]; // outdoor Garmin ride: GPS, no power meter
const ZWIFT = ["time", "watts", "heartrate", "latlng"]; // Zwift: power plus a virtual latlng stream
const IN = ["time", "watts", "heartrate"];

describe("weeks and boundaries", () => {
  it("makes one activities fetch (plus one read of this week's planned sessions) and lists every week, empty ones with zeros, current week in progress", async () => {
    const { sc, urls } = await run([], { weeks: 4 });
    expect(urls.filter((u) => u.includes("/activities?")).length).toBe(1);
    expect(urls.length).toBe(2);
    expect(sc.weeks.map((w: any) => w.week_start)).toEqual(["2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"]);
    expect(sc.weeks.map((w: any) => w.in_progress)).toEqual([false, false, false, true]);
    expect(sc.weeks[0].sessions).toBe(0);
    expect(sc.weeks[0].by_sport.ride).toEqual({ hours: 0, distance_km: 0, load: 0 });
    expect(sc.weeks[0].hit).toBe(false);
    expect(sc.this_week).toEqual({ sessions: 0, target: 5, remaining: 5 });
  });
  it("puts Sunday 23:30 in the old week and Monday 00:30 in the new one (GMT)", async () => {
    const { sc } = await run([act("a", "Run", "2026-11-29T23:30:00"), act("b", "Run", "2026-11-30T00:30:00")], { weeks: 2 });
    expect(sc.weeks[0].sessions).toBe(1);
    expect(sc.weeks[1].sessions).toBe(1);
  });
  it("does the same in summer (BST), including when only the UTC start is given", async () => {
    const now = new Date("2026-06-15T12:00:00Z"); // Monday 15 Jun, BST
    const { sc } = await run([
      act("a", "Run", "2026-06-14T23:30:00"), // Sunday local
      act("b", "Run", "2026-06-15T00:30:00"), // Monday local
      { id: "c", type: "Run", start_date: "2026-06-14T22:30:00Z", moving_time: 100 }, // Sunday 23:30 BST, no local field
      { id: "d", type: "Run", start_date: "2026-06-14T23:30:00Z", moving_time: 100 }, // Monday 00:30 BST
    ], { weeks: 2 }, now);
    expect(sc.weeks.map((w: any) => [w.week_start, w.sessions])).toEqual([["2026-06-08", 2], ["2026-06-15", 2]]);
  });
  it("weekStartOf gives Monday", () => {
    expect(weekStartOf("2026-11-29")).toBe("2026-11-23"); // Sunday
    expect(weekStartOf("2026-11-30")).toBe("2026-11-30"); // Monday
    expect(weekStartOf("2026-12-02")).toBe("2026-11-30");
  });
});

describe("what counts", () => {
  it("counts rides, runs and strength; leaves out walks, hikes and duplicates; lists all in counts_by_type", async () => {
    const zwift = act("z", "VirtualRide", "2026-11-30T08:00:00", { source: "ZWIFT", stream_types: IN, start_date: "2026-11-30T08:00:00Z", icu_training_load: 80, icu_distance: 30000 });
    const dup = act("h", "Ride", "2026-11-30T08:01:00", { oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"], start_date: "2026-11-30T08:01:00Z", icu_training_load: 22 });
    const { sc } = await run([
      zwift, dup,
      act("g", "GravelRide", "2026-11-30T10:00:00", { stream_types: OUT, start_date: "2026-11-30T10:00:00Z" }),
      act("p", "Run", "2026-11-30T11:00:00", { start_date: "2026-11-30T11:00:00Z" }),
      act("w", "Walk", "2026-11-30T12:00:00", { start_date: "2026-11-30T12:00:00Z" }),
      act("k", "Hike", "2026-11-30T13:00:00", { start_date: "2026-11-30T13:00:00Z" }),
      act("s", "WeightTraining", "2026-11-30T14:00:00", { start_date: "2026-11-30T14:00:00Z" }),
      act("sw", "Swim", "2026-11-30T15:00:00", { start_date: "2026-11-30T15:00:00Z" }),
    ], { weeks: 1 });
    const w = sc.weeks[0];
    expect(w.sessions).toBe(4); // zwift, gravel, run, strength
    expect(w.counts_by_type).toEqual({ VirtualRide: 1, GravelRide: 1, Run: 1, Walk: 1, Hike: 1, WeightTraining: 1, Swim: 1 });
    expect(w.by_sport.ride).toEqual({ hours: 2, distance_km: 30, load: 80 }); // the duplicate's 22 load is not added
    expect(w.strength_sessions).toBe(1);
    expect(sc.this_week.remaining).toBe(1);
  });
  it("counts strength at 15 minutes but not at 14", async () => {
    const mk = (id: string, secs: number, day: string) =>
      act(id, "WeightTraining", `${day}T09:00:00`, { moving_time: secs, elapsed_time: secs });
    const { sc } = await run([mk("a", 14 * 60, "2026-11-30"), mk("b", 15 * 60, "2026-11-24")], { weeks: 2 });
    expect(sc.weeks[1].sessions).toBe(0);
    expect(sc.weeks[1].strength_sessions).toBe(0);
    expect(sc.weeks[1].counts_by_type).toEqual({ WeightTraining: 1 });
    expect(sc.weeks[0].sessions).toBe(1);
    expect(sc.weeks[0].strength_sessions).toBe(1);
    // elapsed time can also reach 15 minutes
    const { sc: sc2 } = await run([act("c", "WeightTraining", "2026-11-30T09:00:00", { moving_time: 600, elapsed_time: 900 })], { weeks: 1 });
    expect(sc2.weeks[0].strength_sessions).toBe(1);
  });
});

describe("time in zone source", () => {
  const power = [{ id: "Z1", secs: 600 }, { id: "Z2", secs: 1200 }, { id: "SS", secs: 99 }];
  const hr = [100, 200, 300];
  it("uses power zones for rides with power (incl. Zwift with virtual latlng), HR zones for rides without power and runs, regardless of type/trainer", async () => {
    const { sc } = await run([
      // indoor: Zwift ride has power AND a virtual latlng stream; type/trainer say outdoor
      act("in", "Ride", "2026-11-30T08:00:00", { stream_types: ZWIFT, trainer: false, icu_zone_times: power, icu_hr_zone_times: hr, start_date: "2026-11-30T08:00:00Z" }),
      // outdoor: no power stream, even though it is a VirtualRide with trainer true
      act("out", "VirtualRide", "2026-11-30T10:00:00", { stream_types: OUT, trainer: true, icu_zone_times: power, icu_hr_zone_times: hr, start_date: "2026-11-30T10:00:00Z" }),
      act("run", "Run", "2026-11-30T12:00:00", { stream_types: ["time", "heartrate", "latlng"], icu_hr_zone_times: hr, start_date: "2026-11-30T12:00:00Z" }),
    ], { weeks: 1 });
    expect(sc.weeks[0].time_in_zone.power_secs).toEqual([600, 1200]); // only the ride with power; "SS" ignored
    expect(sc.weeks[0].time_in_zone.hr_secs).toEqual([200, 400, 600]); // ride without power + run
  });
});

describe("streak", () => {
  const w = (hit: boolean, in_progress = false) => ({ hit, in_progress });
  it("counts completed hit weeks back from the latest; in-progress adds 1 only when hit", () => {
    expect(streakOf([w(false), w(true), w(true), w(false, true)])).toBe(2); // not yet hit: neither adds nor breaks
    expect(streakOf([w(false), w(true), w(true), w(true, true)])).toBe(3);
    expect(streakOf([w(true), w(false), w(true), w(true, true)])).toBe(2); // a miss breaks the streak
    expect(streakOf([w(true), w(true), w(false), w(true, true)])).toBe(1); // only the current week
  });
  it("is 0 when the latest completed week missed and the current week has not hit", () => {
    expect(streakOf([w(true), w(false), w(false, true)])).toBe(0);
  });
  it("runs end to end with a custom target", async () => {
    const days = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-30", "2026-11-30"];
    const acts = days.map((d, i) => act(`r${i}`, "Run", `${d}T0${i}:00:00`, { start_date: `${d}T0${i}:00:00Z` }));
    const { sc } = await run(acts, { weeks: 3, target: 3 });
    expect(sc.weeks.map((w: any) => w.hit)).toEqual([true, true, false]);
    expect(sc.current_streak).toBe(2);
    expect(sc.this_week).toEqual({ sessions: 2, target: 3, remaining: 1 });
    const { sc: sc2 } = await run(acts, { weeks: 3, target: 2 });
    expect(sc2.current_streak).toBe(3); // in-progress week has now hit too
  });
});

describe("tool description", () => {
  it("explains the counting rules", () => {
    const d = toolDescriptions.get_weekly_summary;
    expect(d).toMatch(/Walks and hikes do NOT count/);
    expect(d).toMatch(/15 minutes/);
    expect(d).toMatch(/no outdoor power meter/);
  });
});
