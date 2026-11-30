// get_power_curve: windows, indoor rule, best per duration, cache key, both data paths (fake data, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { powerCurveOutput, powerCurveTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z"); // GMT
const ZWIFT = ["time", "watts", "heartrate", "latlng"]; // Zwift: power plus a virtual latlng stream

const curve = (w5: number, w60: number, w300?: number) => ({
  secs: [5, 60, 300, 1200], watts: [w5, w60, w300 ?? 0, 0],
});
const ride = (id: string, local: string, extra: any = {}) => ({
  id, name: id, type: "VirtualRide", source: "ZWIFT", start_date_local: local, start_date: local + "Z",
  moving_time: 3600, elapsed_time: 3600, stream_types: ZWIFT, device_watts: true, ...extra,
});

// A fake cache that remembers what was put.
const fakeCache = () => {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => { store.set(r.url, res); },
  } as any;
};
const run = async (acts: any[], args: any = {}, extra: { curves?: any; cache?: any } = {}) => {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(url.includes("power-curves") ? extra.curves ?? { list: [] } : acts));
  };
  const res: any = await powerCurveTool(env, args, fn, NOW, extra.cache ?? null);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(powerCurveOutput).parse(res.structuredContent)).not.toThrow();
  return { sc: res.structuredContent, urls };
};
const bests = (sc: any, days: number) => sc.windows.find((w: any) => w.days === days).bests;

describe("path a: curves on the activity records", () => {
  it("uses ONE request, defaults to 42 and 90 days, and keeps the best with date and id", async () => {
    const { sc, urls } = await run([
      ride("r1", "2026-11-20T07:00:00", { icu_power_curve: curve(900, 300, 250) }),
      ride("r2", "2026-11-25T07:00:00", { icu_power_curve: curve(850, 320, 240) }),
    ]);
    expect(urls.length).toBe(1);
    expect(sc.windows.map((w: any) => w.days)).toEqual([42, 90]);
    expect(sc.durations_secs).toEqual([5, 60, 300, 1200, 3600]);
    expect(bests(sc, 42)).toEqual([
      { secs: 5, watts: 900, date: "2026-11-20", activity_id: "r1" },
      { secs: 60, watts: 320, date: "2026-11-25", activity_id: "r2" },
      { secs: 300, watts: 250, date: "2026-11-20", activity_id: "r1" },
    ]); // 20 min and 60 min: no data, so left out
    expect(sc.source).toMatch(/activities/);
  });

  it("filters by window using local dates (42 days = 20 Oct to 30 Nov inclusive)", async () => {
    const acts = [
      ride("old", "2026-10-19T23:30:00", { icu_power_curve: curve(1000, 400) }), // day 43: only in 90
      ride("edge", "2026-10-20T00:30:00", { icu_power_curve: curve(800, 350) }), // day 42: in both
      ride("ancient", "2026-08-01T10:00:00", { icu_power_curve: curve(1200, 500) }), // 121 days: in neither
    ];
    const { sc } = await run(acts);
    expect(bests(sc, 42)[0]).toMatchObject({ watts: 800, activity_id: "edge", date: "2026-10-20" });
    expect(bests(sc, 90)[0]).toMatchObject({ watts: 1000, activity_id: "old", date: "2026-10-19" });
    expect(sc.windows[0].from).toBe("2026-10-20");
    expect(sc.windows[0].to).toBe("2026-11-30");
  });

  it("uses London dates in summer (BST), not UTC", async () => {
    const f = async () => new Response(JSON.stringify([
      // 23:30 UTC on 14 Jun is 00:30 on 15 Jun in London; start_date_local says 15 Jun.
      { ...ride("late", "2026-06-15T00:30:00", { icu_power_curve: curve(700, 300) }), start_date: "2026-06-14T23:30:00Z" },
    ]));
    const res: any = await powerCurveTool(env, { windows: [1] }, f, new Date("2026-06-15T12:00:00Z"), null);
    expect(res.structuredContent.windows[0].bests[0]).toMatchObject({ date: "2026-06-15", activity_id: "late" });
  });

  it("applies the indoor rule: Zwift (latlng + watts) in; outdoor HR-only and HealthFit copy out; type and trainer ignored", async () => {
    const acts = [
      ride("zwift", "2026-11-20T07:00:00", { icu_power_curve: curve(600, 300) }),
      // outdoor ride with GPS and heart rate only: not indoor
      ride("outdoor", "2026-11-21T07:00:00", { type: "Ride", source: "GARMIN_CONNECT", stream_types: ["time", "heartrate", "latlng"], device_watts: null, icu_power_curve: curve(2000, 900) }),
      // HealthFit copy of the Zwift ride (typed VirtualRide, trainer true; must not matter)
      ride("copy", "2026-11-20T07:05:00", { oauth_client_name: "HealthFit", source: "OAUTH_CLIENT", trainer: true, stream_types: ["time", "heartrate"], device_watts: null, icu_power_curve: curve(1500, 700) }),
      // a power ride typed Ride with trainer false still counts, because it has real power
      ride("odd", "2026-11-22T07:00:00", { type: "Ride", trainer: false, icu_power_curve: curve(650, 280) }),
    ];
    const { sc } = await run(acts, { windows: [42] });
    expect(bests(sc, 42)[0]).toMatchObject({ watts: 650, activity_id: "odd" });
    expect(sc.rides_considered).toBe(2);
  });

  it("omits missing data and returns empty bests when nothing qualifies", async () => {
    const { sc } = await run([ride("r", "2026-11-20T07:00:00")]);
    expect(sc.windows.every((w: any) => !w.bests || w.bests.length === 0)).toBe(true);
  });

  it("cleans inputs: custom windows and durations, sorted and de-duplicated", async () => {
    const { sc } = await run([ride("r", "2026-11-28T07:00:00", { icu_power_curve: curve(900, 300) })], { windows: [90, 7, 7], durations: [60, 5] });
    expect(sc.windows.map((w: any) => w.days)).toEqual([7, 90]);
    expect(sc.durations_secs).toEqual([5, 60]);
    expect(bests(sc, 7).map((b: any) => b.secs)).toEqual([5, 60]);
  });
});

describe("path b: athlete power-curves endpoint", () => {
  const acts = [
    ride("z1", "2026-11-20T07:00:00"),
    ride("copy", "2026-11-20T07:05:00", { oauth_client_name: "HealthFit", source: "OAUTH_CLIENT", stream_types: ["time", "heartrate"], device_watts: null }),
    ride("z2", "2026-09-10T07:00:00"),
  ];
  const curves = {
    list: [
      { id: "42", secs: [5, 60], watts: [900, 320], activity_id: ["z1", "copy"] },
      { id: "90", secs: [5, 60], watts: [950, 320], activity_id: ["z2", "z1"] },
    ],
  };
  it("uses TWO requests, takes dates from the activities and drops a best set by a duplicate", async () => {
    const { sc, urls } = await run(acts, {}, { curves });
    expect(urls.length).toBe(2);
    expect(urls[1]).toContain("power-curves");
    expect(urls[1]).toContain("curves=r.2026-10-20.2026-11-30,r.2026-09-02.2026-11-30");
    expect(bests(sc, 42)).toEqual([{ secs: 5, watts: 900, date: "2026-11-20", activity_id: "z1" }]);
    expect(bests(sc, 90).map((b: any) => b.activity_id)).toEqual(["z2", "z1"]);
    expect(sc.excluded_efforts).toBe(1);
    expect(sc.source).toMatch(/power-curves endpoint/);
  });
});

describe("cache", () => {
  it("serves the second identical call from the cache, and a different window or duration list misses", async () => {
    const cache = fakeCache();
    const acts = [ride("r", "2026-11-20T07:00:00", { icu_power_curve: curve(900, 300) })];
    const a = await run(acts, {}, { cache });
    const b = await run(acts, {}, { cache });
    expect(a.urls.length).toBe(1);
    expect(b.urls.length).toBe(0);
    expect(b.sc.windows).toEqual(a.sc.windows);
    const c = await run(acts, { windows: [30] }, { cache });
    const d = await run(acts, { durations: [5] }, { cache });
    expect(c.urls.length).toBe(1);
    expect(d.urls.length).toBe(1);
    const keys = [...cache.store.keys()];
    expect(keys.length).toBe(3);
    expect(keys.some((k: string) => k.includes("windows=42,90") && k.includes("durations=5,60,300,1200,3600"))).toBe(true);
  });
  it("reports an intervals.icu error as a tool error, without the key", async () => {
    const res: any = await powerCurveTool(env, {}, async () => new Response("no", { status: 500 }), NOW, null);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).not.toContain("API_KEY");
  });
});
