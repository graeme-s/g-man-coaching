// Tests the MCP tool handlers directly (fake data, no network, no MCP connection).
// Full MCP protocol behaviour is checked separately with `wrangler dev` (see README).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  latestActivityTool, latestOutput, listActivitiesTool, listOutput, snapshotOutput, snapshotTool, toolDescriptions,
} from "../src/tools";

const NOW = new Date("2026-06-15T12:00:00Z");
const fakeEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

const activities = [
  {
    name: "Morning Run", type: "Run", start_date_local: "2026-06-14T07:30:00", moving_time: 1800,
    icu_distance: 5000, average_heartrate: 150, hr_load: 40, icu_rolling_ftp: 250, calories: 400,
    total_elevation_gain: 30, icu_hr_zone_times: [100, 200, 300],
  },
  { name: "Ride", type: "Ride", start_date_local: "2026-06-10T18:00:00" },
];

// Fake fetch that records URLs.
function fake(opts: { acts?: any } = {}) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    let body: any = "acts" in opts ? opts.acts : activities;
    if (url.includes("/wellness/")) body = { weight: 80, restingHR: 50, hrv4TrainingHRV: 70, steps: 1, sleepSecs: 2 };
    else if (url.includes("/wellness?")) body = [{ ctl: 40, atl: 45, rampRate: 1 }];
    return new Response(JSON.stringify(body));
  };
  return { fn, urls };
}

// Check structuredContent against the tool's outputSchema, and that the text block is the same JSON.
function expectValid(res: any, shape: z.ZodRawShape) {
  expect(res.isError).toBeUndefined();
  expect(() => z.object(shape).parse(res.structuredContent)).not.toThrow();
  expect(res.content).toHaveLength(1);
  expect(res.content[0].type).toBe("text");
  expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
}

describe("get_snapshot", () => {
  it("returns structured snapshot matching its schema", async () => {
    const res = await snapshotTool(fakeEnv, fake().fn, NOW);
    expectValid(res, snapshotOutput);
    const s: any = (res as any).structuredContent;
    expect(s.date).toBe("2026-06-15");
    expect(s.fitness).toEqual({ ctl: 40, atl: 45, rampRate: 1 });
    expect(s.recentActivities[0].hrZoneTimes).toEqual([100, 200, 300]);
  });
  it("reports errors as isError", async () => {
    const res: any = await snapshotTool(fakeEnv, async () => { throw new Error("boom"); }, NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("boom");
  });
});

describe("get_latest_activity", () => {
  it("returns the first activity wrapped as {activity}", async () => {
    const res: any = await latestActivityTool(fakeEnv, fake().fn, NOW);
    expectValid(res, latestOutput);
    expect(res.structuredContent.activity.name).toBe("Morning Run");
  });
  it("returns the newest activity even when listed oldest first", async () => {
    const res: any = await latestActivityTool(fakeEnv, fake({ acts: [...activities].reverse() }).fn, NOW);
    expect(res.structuredContent.activity.name).toBe("Morning Run");
  });
  it("reports an intervals.icu error status as isError", async () => {
    const res: any = await latestActivityTool(fakeEnv, async () => new Response("x", { status: 500 }), NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("intervals.icu returned 500");
  });
  it("returns {activity: null} when there are none", async () => {
    const res: any = await latestActivityTool(fakeEnv, fake({ acts: [] }).fn, NOW);
    expectValid(res, latestOutput);
    expect(res.structuredContent).toEqual({ activity: null });
  });
});

describe("list_activities", () => {
  it("defaults to 14 days and maps fields like the snapshot", async () => {
    const f = fake();
    const res: any = await listActivitiesTool(fakeEnv, {}, f.fn, NOW);
    expectValid(res, listOutput);
    expect(res.structuredContent).toMatchObject({ days: 14, from: "2026-06-01", to: "2026-06-15", count: 2 });
    expect(res.structuredContent.activities[0]).toMatchObject({
      date: "2026-06-14", movingTimeSecs: 1800, distanceMetres: 5000, avgHR: 150,
    });
    expect(f.urls[0]).toContain("oldest=2026-06-01&newest=2026-06-15");
  });
  it("lists newest first, with missing fields as null", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: [...activities].reverse() }).fn, NOW);
    expectValid(res, listOutput);
    expect(res.structuredContent.activities.map((a: any) => a.date)).toEqual(["2026-06-14", "2026-06-10"]);
    expect(res.structuredContent.activities[1].avgHR).toBeNull();
  });
  it("uses the athlete's timezone for the window (23:30 UTC in summer is the next day)", async () => {
    const res: any = await listActivitiesTool(fakeEnv, { days: 7 }, fake().fn, new Date("2026-06-15T23:30:00Z"));
    expect(res.structuredContent).toMatchObject({ from: "2026-06-09", to: "2026-06-16" });
  });
  it("reports an intervals.icu error status as isError", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, async () => new Response("x", { status: 401 }), NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("intervals.icu returned 401");
  });
  it("uses the days argument and caps it at 90", async () => {
    const res: any = await listActivitiesTool(fakeEnv, { days: 500 }, fake().fn, NOW);
    expect(res.structuredContent.days).toBe(90);
    expect(res.structuredContent.from).toBe("2026-03-17");
    const res7: any = await listActivitiesTool(fakeEnv, { days: 7 }, fake().fn, NOW);
    expect(res7.structuredContent.from).toBe("2026-06-08");
  });
  it("errors if intervals.icu returns a non-list", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: { error: "bad" } }).fn, NOW);
    expect(res.isError).toBe(true);
  });
});

describe("descriptions", () => {
  it("explain units and the fitness terms", () => {
    for (const d of Object.values(toolDescriptions)) {
      for (const word of ["kg", "ms", "bpm", "seconds", "metres", "W", "CTL", "ATL", "Form", "rampRate", "hrZoneTimes"]) {
        expect(d).toContain(word);
      }
    }
  });
});
