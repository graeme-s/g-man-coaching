// get_hr_curve: request URL, best per duration with date and id, types, cache, fallbacks (fake data shaped from HRCurve, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { hrCurveOutput, hrCurveTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z");
const BASE = "https://intervals.icu/api/v1/athlete/i0/hr-curves";

// DataCurveSetHRCurve: one HRCurve per requested curve, in request order, plus the activities map.
const answer = () => ({
  list: [
    { id: "42d", days: 42, secs: [300, 1200, 3600], values: [171, 163, 0], activity_id: ["a1", "a2", ""] },
    { id: "90d", days: 90, secs: [300, 1200, 3600], values: [175, 166, 154], activity_id: ["a3", "a3", "a4"] },
  ],
  activities: {
    a1: { id: "a1", start_date_local: "2026-11-20T07:00:00" }, a2: { id: "a2", start_date_local: "2026-11-25T07:00:00" },
    a3: { id: "a3", start_date_local: "2026-10-01T18:30:00" }, a4: { id: "a4", start_date_local: "2026-09-15T08:00:00" },
  },
});
const fakeCache = () => {
  const store = new Map<string, Response>();
  return { store, match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as any;
};
const run = async (args: any = {}, respond: (url: string) => Response | Promise<Response> = () => new Response(JSON.stringify(answer())), cache: any = null) => {
  const urls: string[] = [];
  const res: any = await hrCurveTool(env, args, async (u: string) => { urls.push(u); return respond(u); }, NOW, cache);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(hrCurveOutput).parse(res.structuredContent)).not.toThrow();
  return { sc: res.structuredContent, urls };
};

describe("get_hr_curve", () => {
  it("makes ONE request with the defaults and returns bests with date and activity id", async () => {
    const { sc, urls } = await run();
    expect(urls).toEqual([`${BASE}?type=VirtualRide&curves=42d,90d`]);
    expect(sc.type).toBe("VirtualRide");
    expect(sc.durations_secs).toEqual([300, 1200, 3600]);
    expect(sc.windows[0]).toEqual({ days: 42, from: "2026-10-20", to: "2026-11-30", bests: [
      { secs: 300, bpm: 171, date: "2026-11-20", activity_id: "a1" },
      { secs: 1200, bpm: 163, date: "2026-11-25", activity_id: "a2" }, // 60 min is 0 bpm = no data, left out
    ] });
    expect(sc.windows[1].bests.map((b: any) => b.bpm)).toEqual([175, 166, 154]);
  });
  it("honours type, windows and durations", async () => {
    const { sc, urls } = await run({ type: "Run", windows: [30, 7, 7], durations: [1200] }, () => new Response(JSON.stringify({ list: [answer().list[0], answer().list[1]], activities: answer().activities })));
    expect(urls[0]).toBe(`${BASE}?type=Run&curves=7d,30d`);
    expect(sc.windows.map((w: any) => w.days)).toEqual([7, 30]);
    expect(sc.windows[0].bests).toEqual([{ secs: 1200, bpm: 163, date: "2026-11-25", activity_id: "a2" }]);
  });
  it("keeps a best without a date when the activities map has no entry", async () => {
    const { sc } = await run({}, () => new Response(JSON.stringify({ list: [answer().list[0], answer().list[1]] })));
    expect(sc.windows[0].bests[0]).toEqual({ secs: 300, bpm: 171, activity_id: "a1" });
  });
  it("retries with date ranges after a 4xx on the 42d form", async () => {
    const { sc, urls } = await run({}, (u) => u.includes("42d") ? new Response("no", { status: 422 }) : new Response(JSON.stringify(answer())));
    expect(urls[1]).toBe(`${BASE}?type=VirtualRide&curves=r.2026-10-20.2026-11-30,r.2026-09-02.2026-11-30`);
    expect(sc.hr_curve_unavailable).toBeUndefined();
    expect(sc.windows[0].bests.length).toBe(2);
  });
  it("falls back to hr_curve_unavailable (never an error) on a failure, and does not cache it", async () => {
    const cache = fakeCache();
    const { sc } = await run({}, () => new Response("boom", { status: 500 }), cache);
    expect(sc.hr_curve_unavailable).toBe(true);
    expect(sc.attempts).toEqual([{ query: "type=VirtualRide&curves=42d,90d", status: 500 }]);
    expect(cache.store.size).toBe(0);
    const net = await run({}, () => { throw new Error("down"); });
    expect(net.sc.hr_curve_unavailable).toBe(true);
  });
  it("caches a good answer for 1 hour (key has day, type, windows, durations)", async () => {
    const cache = fakeCache();
    const first = await run({}, undefined, cache);
    const second = await run({}, () => new Response("boom", { status: 500 }), cache);
    expect(first.urls.length).toBe(1);
    expect(second.urls.length).toBe(0);
    expect(second.sc.windows[0].bests.length).toBe(2);
    expect([...cache.store.keys()][0]).toContain("type=VirtualRide&windows=42,90&durations=300,1200,3600");
    expect(cache.store.get([...cache.store.keys()][0])!.headers.get("Cache-Control")).toContain("max-age=3600");
  });
});
