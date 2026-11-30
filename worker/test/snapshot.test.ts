import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { getLatest, getSnapshot } from "../src/snapshot";

// Fixed "now": 2026-06-15 12:00 UTC, so the 14-day window starts 2026-06-01.
const NOW = new Date("2026-06-15T12:00:00Z");
const fakeEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

// Small made-up data (not real).
const todayWellness = { weight: 80.5, restingHR: 50, hrv4TrainingHRV: 70, hrvSDNN: 99, steps: 9000, sleepSecs: 27000 };
const wellnessDays = [
  { id: "2026-06-12", ctl: 40, atl: 45, rampRate: 1.5, weight: 81 },
  { id: "2026-06-13", ctl: 41, atl: 46, rampRate: 2.5, weight: 80.2 },
  { id: "2026-06-14", ctl: null, atl: null, rampRate: null, weight: null },
];
const activities = [
  {
    name: "Morning Run", type: "Run", start_date_local: "2026-06-14T07:30:00", moving_time: 1800,
    icu_distance: 5000, average_heartrate: 150, hr_load: 40, icu_rolling_ftp: 250, calories: 400,
    total_elevation_gain: 30, icu_hr_zone_times: [100, 200, 300], extra: "ignored",
  },
  { name: "Ride", type: "Ride", start_date_local: "2026-06-10T18:00:00" },
];

// Fake fetch: picks the response by URL and records the calls.
function fakeFetch(opts: { today?: any; range?: any; acts?: any } = {}) {
  const calls: { url: string; headers: any }[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers });
    let body: any;
    if (url.includes("/wellness/")) body = "today" in opts ? opts.today : todayWellness;
    else if (url.includes("/wellness?")) body = "range" in opts ? opts.range : wellnessDays;
    else body = "acts" in opts ? opts.acts : activities;
    return new Response(JSON.stringify(body));
  };
  return { fn, calls };
}

describe("getSnapshot", () => {
  it("maps all fields", async () => {
    const { fn } = fakeFetch();
    const s = await getSnapshot(fakeEnv, NOW, fn);
    expect(s.date).toBe("2026-06-15");
    expect(s.wellness).toEqual({ weight: 80.5, restingHR: 50, hrv: 70, steps: 9000, sleepSecs: 27000 });
    expect(s.fitness).toEqual({ ctl: 41, atl: 46, rampRate: 2.5 });
    expect(s.recentActivities[0]).toEqual({
      date: "2026-06-14", name: "Morning Run", type: "Run", movingTimeSecs: 1800, distanceMetres: 5000,
      avgHR: 150, hrLoad: 40, eftp: 250, calories: 400, elevationGain: 30, hrZoneTimes: [100, 200, 300],
    });
    expect(s.recentActivities).toHaveLength(2);
  });

  it("calls intervals.icu with the right URLs and Basic auth", async () => {
    const { fn, calls } = fakeFetch();
    await getSnapshot(fakeEnv, NOW, fn);
    const urls = calls.map((c) => c.url).sort();
    expect(urls).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/activities?oldest=2026-06-01&newest=2026-06-15",
      "https://intervals.icu/api/v1/athlete/i0/wellness/2026-06-15",
      "https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-06-01&newest=2026-06-15",
    ]);
    expect(calls[0].headers.Authorization).toBe("Basic " + btoa("API_KEY:k"));
  });

  it("falls back to hrvSDNN when hrv4TrainingHRV is missing", async () => {
    const { fn } = fakeFetch({ today: { hrvSDNN: 55 } });
    expect((await getSnapshot(fakeEnv, NOW, fn)).wellness.hrv).toBe(55);
  });

  it("falls back to the most recent weight in the 14 days", async () => {
    const { fn } = fakeFetch({ today: { weight: null } });
    expect((await getSnapshot(fakeEnv, NOW, fn)).wellness.weight).toBe(80.2);
  });

  it("weight is null when no weight anywhere", async () => {
    const { fn } = fakeFetch({ today: {}, range: [{ ctl: 1, atl: 2, rampRate: 3 }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).wellness.weight).toBeNull();
  });

  it("missing wellness fields are left out of the JSON (undefined)", async () => {
    const { fn } = fakeFetch({ today: {} });
    const s = await getSnapshot(fakeEnv, NOW, fn);
    expect(JSON.parse(JSON.stringify(s)).wellness).toEqual({ weight: 80.2 });
  });

  it("latestFitness is the last day whose ctl is not null", async () => {
    const { fn } = fakeFetch();
    expect((await getSnapshot(fakeEnv, NOW, fn)).fitness.ctl).toBe(41);
  });

  it("fitness is all null when no day has ctl", async () => {
    const { fn } = fakeFetch({ range: [{ ctl: null }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).fitness).toEqual({ ctl: null, atl: null, rampRate: null });
  });

  it("handles non-array responses (errors from intervals.icu)", async () => {
    const { fn } = fakeFetch({ range: { error: "x" }, acts: { error: "y" } });
    const s = await getSnapshot(fakeEnv, NOW, fn);
    expect(s.fitness).toEqual({ ctl: null, atl: null, rampRate: null });
    expect(s.recentActivities).toEqual([]);
  });

  it("activity with missing fields maps to undefined", async () => {
    const { fn } = fakeFetch();
    const a = (await getSnapshot(fakeEnv, NOW, fn)).recentActivities[1];
    expect(a.date).toBe("2026-06-10");
    expect(a.avgHR).toBeUndefined();
    expect(a.hrZoneTimes).toBeUndefined();
  });

  it("activity with no start date gets undefined date", async () => {
    const { fn } = fakeFetch({ acts: [{ name: "x" }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).recentActivities[0].date).toBeUndefined();
  });

  it("rejects when the network fails", async () => {
    const fn = async () => { throw new Error("boom"); };
    await expect(getSnapshot(fakeEnv, NOW, fn)).rejects.toThrow("boom");
  });
});

describe("getLatest", () => {
  it("returns the first activity, raw", async () => {
    const { fn, calls } = fakeFetch();
    expect(await getLatest(fakeEnv, NOW, fn)).toEqual(activities[0]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("activities?oldest=2026-06-01&newest=2026-06-15");
  });
  it("returns undefined for an empty list", async () => {
    const { fn } = fakeFetch({ acts: [] });
    expect(await getLatest(fakeEnv, NOW, fn)).toBeUndefined();
  });
  it("passes through a non-array response", async () => {
    const { fn } = fakeFetch({ acts: { error: "nope" } });
    expect(await getLatest(fakeEnv, NOW, fn)).toEqual({ error: "nope" });
  });
});

// Route tests: replace the global fetch so no real network call happens.
describe("GET / routes", () => {
  afterEach(() => vi.restoreAllMocks());
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://example.com${path}`, init), env as any, {} as ExecutionContext);
  const mockNetwork = (opts?: Parameters<typeof fakeFetch>[0]) =>
    vi.spyOn(globalThis, "fetch").mockImplementation((u: any, i?: any) => fakeFetch(opts).fn(String(u), i));

  it("mode=snapshot returns the snapshot", async () => {
    mockNetwork();
    const res = await call("/?mode=snapshot", { headers: { Origin: "https://graeme-s.github.io" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://graeme-s.github.io");
    const body: any = await res.json();
    expect(body.fitness.ctl).toBe(41);
    expect(Object.keys(body).sort()).toEqual(["date", "fitness", "recentActivities", "wellness"]);
  });

  it("mode=latest returns the raw latest activity", async () => {
    mockNetwork();
    const res = await call("/?mode=latest");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(activities[0]);
  });

  it("mode=latest with no activities gives an empty 200 body", async () => {
    mockNetwork({ acts: [] });
    const res = await call("/?mode=latest");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("missing or bad mode returns 400", async () => {
    for (const p of ["/", "/?mode=other"]) {
      const res = await call(p);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Use ?mode=snapshot or ?mode=latest" });
    }
  });

  it("errors return 500 with the message", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const res = await call("/?mode=snapshot");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "network down" });
  });
});
