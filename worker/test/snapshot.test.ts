import { describe, expect, it } from "vitest";
import { IntervalsError } from "../src/intervals";
import { buildSnapshot, mapActivity } from "../src/snapshot";

const getSnapshot = async (...args: Parameters<typeof buildSnapshot>) => (await buildSnapshot(...args)).snapshot;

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
    // One 60-day wellness request; today's record is the entry with today's id.
    if (url.includes("/wellness?")) {
      const range = "range" in opts ? opts.range : wellnessDays;
      body = Array.isArray(range) ? [...range, { id: "2026-06-15", ...("today" in opts ? opts.today : todayWellness) }] : range;
    }
    else body = "acts" in opts ? opts.acts : activities;
    return new Response(JSON.stringify(body));
  };
  return { fn, calls };
}

describe("mapActivity load and power fields (issue #37)", () => {
  // ZRL race on 24 Nov: heart-rate load 87, but training load (what feeds CTL/ATL) 66.
  const race = {
    name: "Zwift Racing League", type: "VirtualRide", start_date_local: "2026-11-24T19:00:00",
    hr_load: 87, icu_training_load: 66, icu_average_watts: 210, icu_weighted_avg_watts: 235,
  };
  it("shows trainingLoad and hrLoad separately, plus avgPower and normalisedPower", () => {
    expect(mapActivity(race)).toMatchObject({ trainingLoad: 66, hrLoad: 87, avgPower: 210, normalisedPower: 235 });
  });
  it("leaves them null (later stripped from tool output) when absent", () => {
    expect(mapActivity({ name: "Run", hr_load: 40 })).toMatchObject({ trainingLoad: null, hrLoad: 40, avgPower: null, normalisedPower: null });
  });
});

describe("getSnapshot", () => {
  it("maps all fields", async () => {
    const { fn } = fakeFetch();
    const s = await getSnapshot(fakeEnv, NOW, fn);
    expect(s.date).toBe("2026-06-15");
    expect(s.wellness).toEqual({ weight: 80.5, restingHR: 50, hrv: 70, steps: 9000, sleepSecs: 27000 });
    expect(s.fitness).toEqual({ ctl: 41, atl: 46, rampRate: 2.5 });
    expect(s.recentActivities[0]).toEqual({
      id: null, is_race: false, date: "2026-06-14", name: "Morning Run", type: "Run", movingTimeSecs: 1800, distanceMetres: 5000,
      avgHR: 150, trainingLoad: null, hrLoad: 40, avgPower: null, normalisedPower: null, eftp: 250, calories: 400, elevationGain: 30, hrZoneTimes: [100, 200, 300],
      source: null, can_edit_feedback: true, // added by #63 (additive)
    });
    expect(s.recentActivities).toHaveLength(2);
  });

  it("calls intervals.icu with the right URLs and Basic auth", async () => {
    const { fn, calls } = fakeFetch();
    await getSnapshot(fakeEnv, NOW, fn);
    // The `fields=` part of each URL is covered in fields.test.ts.
    const urls = calls.map((c) => c.url.split("&fields=")[0]).sort();
    expect(urls).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/activities?oldest=2026-06-01&newest=2026-06-15",
      "https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-04-17&newest=2026-06-15",
    ]);
    expect(calls[0].headers.Authorization).toBe("Basic " + btoa("API_KEY:k"));
  });

  it("makes exactly one wellness request (the 60-day range) and one activities request", async () => {
    const { fn, calls } = fakeFetch();
    await getSnapshot(fakeEnv, NOW, fn);
    expect(calls.filter((c) => c.url.includes("/wellness"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/activities"))).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("hrv uses hrv first, then hrv4TrainingHRV, then hrvSDNN", async () => {
    const hrvOf = async (today: any) => (await getSnapshot(fakeEnv, NOW, fakeFetch({ today }).fn)).wellness.hrv;
    expect(await hrvOf({ hrv: 80, hrv4TrainingHRV: 70, hrvSDNN: 60 })).toBe(80);
    expect(await hrvOf({ hrv: null, hrv4TrainingHRV: 70, hrvSDNN: 60 })).toBe(70);
    expect(await hrvOf({ hrvSDNN: 55 })).toBe(55);
    expect(await hrvOf({})).toBeNull();
  });

  it("falls back to the most recent weight in the 14 days", async () => {
    const { fn } = fakeFetch({ today: { weight: null } });
    expect((await getSnapshot(fakeEnv, NOW, fn)).wellness.weight).toBe(80.2);
  });

  it("weight is null when no weight anywhere", async () => {
    const { fn } = fakeFetch({ today: {}, range: [{ ctl: 1, atl: 2, rampRate: 3 }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).wellness.weight).toBeNull();
  });

  it("missing wellness fields are null, not left out", async () => {
    const { fn } = fakeFetch({ today: {} });
    const s = await getSnapshot(fakeEnv, NOW, fn);
    expect(JSON.parse(JSON.stringify(s)).wellness).toEqual({
      weight: 80.2, restingHR: null, hrv: null, steps: null, sleepSecs: null,
    });
  });

  it("latestFitness skips a day where ctl is undefined (missing)", async () => {
    const { fn } = fakeFetch({ range: [{ id: "a", ctl: 40, atl: 45, rampRate: 1 }, { id: "b", atl: 99 }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).fitness).toEqual({ ctl: 40, atl: 45, rampRate: 1 });
  });

  it("recentActivities are sorted newest first, whatever order the API returns", async () => {
    const { fn } = fakeFetch({ acts: [...activities].reverse() });
    const dates = (await getSnapshot(fakeEnv, NOW, fn)).recentActivities.map((a) => a.date);
    expect(dates).toEqual(["2026-06-14", "2026-06-10"]);
  });

  it("uses the athlete's timezone for today: 23:30 UTC is already tomorrow in London in summer (BST)", async () => {
    const { fn, calls } = fakeFetch();
    const s = await getSnapshot(fakeEnv, new Date("2026-06-15T23:30:00Z"), fn);
    expect(s.date).toBe("2026-06-16");
    expect(calls.map((c) => c.url).join(" ")).toContain("wellness?oldest=2026-04-18&newest=2026-06-16");
    expect(calls.map((c) => c.url).join(" ")).toContain("oldest=2026-06-02&newest=2026-06-16");
  });

  it("23:30 UTC in winter (GMT) is still the same day in London", async () => {
    const { fn } = fakeFetch();
    expect((await getSnapshot(fakeEnv, new Date("2026-01-15T23:30:00Z"), fn)).date).toBe("2026-01-15");
  });

  it("TIMEZONE setting is honoured", async () => {
    const { fn } = fakeFetch();
    const tzEnv = { ...fakeEnv, TIMEZONE: "Pacific/Auckland" }; // UTC+12 in June
    expect((await getSnapshot(tzEnv, new Date("2026-06-15T13:00:00Z"), fn)).date).toBe("2026-06-16");
  });

  it("a non-OK response from intervals.icu throws an error with the status only", async () => {
    const fn = async () => new Response("denied", { status: 401 });
    const err: any = await getSnapshot(fakeEnv, NOW, fn).catch((e) => e);
    expect(err).toBeInstanceOf(IntervalsError);
    expect(err.status).toBe(401);
    expect(err.message).toBe("intervals.icu returned 401");
    expect(err.message).not.toContain("k");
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

  it("activity with missing fields maps to null", async () => {
    const { fn } = fakeFetch();
    const a = (await getSnapshot(fakeEnv, NOW, fn)).recentActivities[1];
    expect(a.date).toBe("2026-06-10");
    expect(a.avgHR).toBeNull();
    expect(a.hrZoneTimes).toBeNull();
    expect(a.calories).toBeNull();
  });

  it("activity with no start date gets a null date", async () => {
    const { fn } = fakeFetch({ acts: [{ name: "x" }] });
    expect((await getSnapshot(fakeEnv, NOW, fn)).recentActivities[0].date).toBeNull();
  });

  it("rejects when the network fails", async () => {
    const fn = async () => { throw new Error("boom"); };
    await expect(getSnapshot(fakeEnv, NOW, fn)).rejects.toThrow("boom");
  });
});

describe("today's wellness missing", () => {
  it("treats a 404 for today's wellness as an empty day, not an error", async () => {
    const fetchFn = async (url: RequestInfo | URL) => {
      const u = String(url);
      if (/wellness\/\d{4}-\d{2}-\d{2}$/.test(u)) return new Response("not found", { status: 404 });
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const snap = await getSnapshot(fakeEnv as any, NOW, fetchFn as any);
    expect(snap.wellness.weight).toBeNull();
    expect(snap.wellness.hrv).toBeNull();
  });
});
