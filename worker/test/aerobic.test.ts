// get_aerobic_efficiency: bucket selection, the 10-minute rule, windows, fallback and cache (fake data, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { aerobicOutput, aerobicTool } from "../src/tools";
import { buildBuckets, readBucket } from "../src/aerobic";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z"); // GMT

// A PowerHRCurve shaped like the OpenAPI schema: buckets of 25 W from 0 W (index 6 = 150 W, 7 = 175, 8 = 200, 9 = 225).
const curve = (hr: Record<number, [number, number]>) => {
  const bpm = Array(12).fill(0), minutes = Array(12).fill(0);
  for (const [w, [b, m]] of Object.entries(hr)) { bpm[Number(w) / 25] = b; minutes[Number(w) / 25] = m; }
  return { minWatts: 0, maxWatts: 300, bucketSize: 25, bpm, cadence: Array(12).fill(85), minutes, lthr: 165, max_hr: 190, ftp: 250 };
};

const fakeCache = () => {
  const store = new Map<string, Response>();
  return { store, match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as any;
};
const run = async (cur: any, prev: any, args: any = {}, cache: any = null) => {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    const isCurrent = url.includes("start=2026-11-03"); // last 28 days: 3 Nov to 30 Nov
    const body = isCurrent ? cur : prev;
    return body instanceof Error ? new Response("boom", { status: 500 }) : new Response(JSON.stringify(body));
  };
  const res: any = await aerobicTool(env, args, fn, NOW, cache);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(aerobicOutput).parse(res.structuredContent)).not.toThrow();
  return { sc: res.structuredContent, urls };
};

describe("bucket selection", () => {
  it("picks the bucket that contains the target watts", () => {
    const c = curve({ 175: [140, 30] });
    expect(readBucket(c, 175)).toEqual({ bpm: 140, minutes: 30 });
    expect(readBucket(c, 150)).toBeUndefined(); // empty
  });
  it("works with a different start and bucket size (5 W buckets from 100 W)", () => {
    const c = { minWatts: 100, bucketSize: 5, bpm: Array(30).fill(0), minutes: Array(30).fill(0) };
    c.bpm[(175 - 100) / 5] = 143; c.minutes[(175 - 100) / 5] = 12;
    expect(readBucket(c, 175)).toEqual({ bpm: 143, minutes: 12 });
    expect(readBucket(c, 150)).toBeUndefined();
  });
  it("is undefined for a target below the curve or a malformed curve", () => {
    expect(readBucket({ minWatts: 200, bucketSize: 25, bpm: [150], minutes: [20] }, 175)).toBeUndefined();
    expect(readBucket({}, 175)).toBeUndefined();
    expect(readBucket(null, 175)).toBeUndefined();
  });
});

describe("minimum minutes rule", () => {
  it("ignores a bucket with under 10 minutes (9 out, 10 in)", () => {
    expect(readBucket(curve({ 175: [140, 9] }), 175)).toBeUndefined();
    expect(readBucket(curve({ 175: [140, 10] }), 175)).toEqual({ bpm: 140, minutes: 10 });
  });
  it("gives no change when either side is short, and only the side that has data", () => {
    const [b150, b175] = buildBuckets(curve({ 150: [130, 40], 175: [140, 30] }), curve({ 150: [135, 5], 175: [145, 25] }));
    expect(b150).toEqual({ watts: 150, current: { bpm: 130, minutes: 40 } });
    expect(b175).toEqual({ watts: 175, current: { bpm: 140, minutes: 30 }, previous: { bpm: 145, minutes: 25 }, change_bpm: -5, direction: "down" });
  });
  it("direction: flat within 2 bpm, up when the heart rate rose", () => {
    const b = buildBuckets(curve({ 150: [132, 20], 175: [150, 20], 200: [160, 20] }), curve({ 150: [130, 20], 175: [140, 20], 200: [162, 20] }));
    expect(b.map((x) => x.direction)).toEqual(["flat", "up", "flat", undefined]);
    expect(b[1].change_bpm).toBe(10);
  });
});

describe("get_aerobic_efficiency", () => {
  it("makes two requests (current and previous 28 days, VirtualRide) and returns the four buckets", async () => {
    const { sc, urls } = await run(curve({ 175: [140, 30], 200: [150, 15] }), curve({ 175: [146, 22], 200: [152, 40] }));
    expect(urls.sort()).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/power-hr-curve?start=2026-11-03&end=2026-11-30&type=VirtualRide",
      "https://intervals.icu/api/v1/athlete/i0/power-hr-curve?start=2026-10-06&end=2026-11-02&type=VirtualRide",
    ].sort());
    expect(sc.window_days).toBe(28);
    expect(sc.current_window).toEqual({ from: "2026-11-03", to: "2026-11-30" });
    expect(sc.previous_window).toEqual({ from: "2026-10-06", to: "2026-11-02" });
    expect(sc.buckets.map((b: any) => b.watts)).toEqual([150, 175, 200, 225]);
    expect(sc.buckets[1]).toEqual({ watts: 175, current: { bpm: 140, minutes: 30 }, previous: { bpm: 146, minutes: 22 }, change_bpm: -6, direction: "down" });
    expect(sc.buckets[2].change_bpm).toBe(-2);
    expect(sc.buckets[2].direction).toBe("flat");
  });
  it("honours window_days", async () => {
    const urls: string[] = [];
    const res: any = await aerobicTool(env, { window_days: 7 }, async (u: string) => { urls.push(u); return new Response(JSON.stringify(curve({}))); }, NOW, null);
    expect(res.structuredContent.current_window).toEqual({ from: "2026-11-24", to: "2026-11-30" });
    expect(res.structuredContent.previous_window).toEqual({ from: "2026-11-17", to: "2026-11-23" });
  });
  it("falls back to aerobic_efficiency_unavailable (never an error) when a request fails", async () => {
    const { sc } = await run(curve({ 175: [140, 30] }), new Error("x"));
    expect(sc.aerobic_efficiency_unavailable).toBe(true);
    expect(sc.buckets).toBeUndefined();
  });
  it("caches a good answer for 1 hour, but not a failure", async () => {
    const cache = fakeCache();
    const first = await run(curve({ 175: [140, 30] }), curve({ 175: [146, 22] }), {}, cache);
    expect(first.urls.length).toBe(2);
    const second = await run(curve({}), curve({}), {}, cache);
    expect(second.urls.length).toBe(0); // answered from the cache, no request made
    expect(second.sc.buckets[1].change_bpm).toBe(-6);
    const cache2 = fakeCache();
    await run(curve({}), new Error("x"), {}, cache2);
    expect(cache2.store.size).toBe(0);
  });
});
