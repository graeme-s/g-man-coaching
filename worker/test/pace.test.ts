// get_run_pace: request URLs, m/s and seconds -> min/km formatting, empty results, each fallback, caching
// (fake data shaped from the PaceCurve / SportSettings schemas, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runPaceOutput, runPaceTool } from "../src/tools";
import { formatPace, formatTime, thresholdPaceFrom } from "../src/pace";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z");
const API = "https://intervals.icu/api/v1/athlete/i0/";
const CURVES = `${API}pace-curves?type=Run&curves=42d,365d`;
const EFFORTS = `${API}activity-pace-curves?oldest=2025-12-01&newest=2026-11-30&type=Run&distances=5000`;
const SETTINGS = `${API}sport-settings`;

// DataCurveSetPaceCurve: one curve per requested window; values are best times in seconds for distance[i].
const curves = () => ({
  list: [
    { id: "42d", days: 42, distance: [1000, 5000, 10000], values: [262, 1475, 0], activity_id: ["r1", "r2", ""] },
    { id: "365d", days: 365, distance: [1000, 5000, 10000], values: [250, 1450, 3100], activity_id: ["r3", "r4", "r5"] },
  ],
  activities: {
    r1: { id: "r1", start_date_local: "2026-11-14T09:00:00" }, r2: { id: "r2", start_date_local: "2026-11-21T09:00:00" },
    r3: { id: "r3", start_date_local: "2026-05-02T09:00:00" }, r4: { id: "r4", start_date_local: "2026-06-06T09:00:00" }, r5: { id: "r5", start_date_local: "2026-04-11T09:00:00" },
  },
});
const efforts = () => ({
  distances: [5000],
  curves: [
    { id: "p1", start_date_local: "2026-06-06T09:00:00", secs: [1450] },
    { id: "p3", start_date_local: "2026-11-21T09:00:00", secs: [1475] },
    { id: "p2", start_date_local: "2026-09-12T09:00:00", secs: [1490] },
    { id: "p0", start_date_local: "2026-10-01T09:00:00", secs: [0] }, // no 5 km in that run
  ],
});
const settings = (extra: object = {}) => [{ types: ["Ride", "VirtualRide"], ftp: 250 }, { types: ["Run"], threshold_pace: 3.4, pace_units: "MINS_KM", ...extra }];

const fakeCache = () => {
  const store = new Map<string, Response>();
  return { store, match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as any;
};
type Answers = { curves?: () => Response; efforts?: () => Response; settings?: () => Response };
const json = (b: unknown) => new Response(JSON.stringify(b));
const run = async (args: any = {}, a: Answers = {}, cache: any = null) => {
  const urls: string[] = [];
  const res: any = await runPaceTool(env, args, async (u: string) => {
    urls.push(u);
    if (u.includes("activity-pace-curves")) return (a.efforts ?? (() => json(efforts())))();
    if (u.includes("pace-curves")) return (a.curves ?? (() => json(curves())))();
    if (u.includes("sport-settings")) return (a.settings ?? (() => json(settings())))();
    throw new Error("unexpected " + u);
  }, NOW, cache);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(runPaceOutput).parse(res.structuredContent)).not.toThrow();
  return { sc: res.structuredContent, urls };
};

describe("formatting", () => {
  it("formats times and paces as m:ss, and h:mm:ss over an hour", () => {
    expect(formatTime(1475)).toBe("24:35");
    expect(formatPace(295)).toBe("4:55");
    expect(formatTime(3725)).toBe("1:02:05");
  });
  it("converts threshold pace from m/s to min/km (3.4 m/s = 4:54/km), and does not guess an odd unit", () => {
    expect(thresholdPaceFrom({ threshold_pace: 3.4, pace_units: "MINS_KM" })).toMatchObject({ raw: 3.4, pace: "4:54", pace_secs_per_km: 294, pace_units: "MINS_KM" });
    expect(thresholdPaceFrom({ threshold_pace: 300, pace_units: "SECS_100M" })).toEqual({ raw: 300, pace_units: "SECS_100M", note: expect.stringContaining("NOT converted") });
    expect(thresholdPaceFrom({ pace_units: "MINS_KM" })).toBeUndefined();
    expect(thresholdPaceFrom({ threshold_pace: 0 })).toBeUndefined();
  });
});

describe("get_run_pace", () => {
  it("makes the three requests and returns bests, efforts and threshold pace", async () => {
    const { sc, urls } = await run();
    expect(urls.sort()).toEqual([CURVES, EFFORTS, SETTINGS].sort());
    expect(sc.type).toBe("Run");
    expect(sc.windows[0]).toEqual({ days: 42, from: "2026-10-20", to: "2026-11-30", bests: [
      { distance_m: 1000, label: "1 km", time_secs: 262, time: "4:22", pace: "4:22", pace_secs_per_km: 262, date: "2026-11-14", activity_id: "r1" },
      { distance_m: 5000, label: "5 km", time_secs: 1475, time: "24:35", pace: "4:55", pace_secs_per_km: 295, date: "2026-11-21", activity_id: "r2" },
    ] }); // 10 km value 0 = no data, left out
    expect(sc.windows[1].bests.map((b: any) => [b.label, b.time, b.pace])).toEqual([["1 km", "4:10", "4:10"], ["5 km", "24:10", "4:50"], ["10 km", "51:40", "5:10"]]);
    // Newest first; the run with no 5 km time is left out.
    expect(sc.efforts_5k.map((e: any) => e.date)).toEqual(["2026-11-21", "2026-09-12", "2026-06-06"]);
    expect(sc.efforts_5k[0]).toEqual({ date: "2026-11-21", activity_id: "p3", time_secs: 1475, time: "24:35", pace: "4:55", pace_secs_per_km: 295 });
    expect(sc.threshold_pace).toMatchObject({ raw: 3.4, pace: "4:54", pace_units: "MINS_KM" });
    expect(sc.attempts).toBeUndefined();
  });
  it("honours windows and days_for_5k, and keeps only 10 efforts", async () => {
    const many = { distances: [5000], curves: Array.from({ length: 14 }, (_, i) => ({ id: `p${i}`, start_date_local: `2026-0${1 + (i % 9)}-1${i % 9}T09:00:00`, secs: [1500 + i] })) };
    const { sc, urls } = await run({ windows: [30, 7, 7], days_for_5k: 90 }, { efforts: () => json(many), curves: () => json(curves()) });
    expect(urls).toContain(`${API}pace-curves?type=Run&curves=7d,30d`);
    expect(urls).toContain(`${API}activity-pace-curves?oldest=2026-09-02&newest=2026-11-30&type=Run&distances=5000`);
    expect(sc.efforts_5k.length).toBe(10);
  });
  it("says plainly when there are no runs (empty curves and no efforts)", async () => {
    const empty = { list: [{ id: "42d", distance: [], values: [], activity_id: [] }, { id: "365d" }], activities: {} };
    const { sc } = await run({}, { curves: () => json(empty), efforts: () => json({ curves: [] }), settings: () => json([{ types: ["Ride"] }]) });
    expect(sc.windows.map((w: any) => [w.bests, w.note])).toEqual([[undefined, "no runs in this window"], [undefined, "no runs in this window"]]);
    expect(sc.efforts_5k).toEqual([]);
    expect(sc.efforts_5k_note).toBe("no 5 km runs in the last 365 days");
    expect(sc.pace_curve_unavailable).toBeUndefined();
    expect(sc.efforts_5k_unavailable).toBeUndefined();
    expect(sc.threshold_pace).toBeUndefined(); // no Run threshold set: left out, not an error
    expect(sc.threshold_pace_unavailable).toBeUndefined();
  });
  it("drops a value that is not a believable running time (unit guard)", async () => {
    const odd = { list: [{ distance: [1000, 5000], values: [4, 5], activity_id: ["a", "b"] }, { distance: [1000], values: [4], activity_id: ["a"] }] };
    const { sc } = await run({}, { curves: () => json(odd) });
    expect(sc.windows[0].bests).toBeUndefined();
    expect(sc.windows[0].note).toBe("no runs in this window");
  });
  it("retries the curves with date ranges after a 4xx", async () => {
    let n = 0;
    const { sc, urls } = await run({}, { curves: () => (n++ === 0 ? new Response("no", { status: 422 }) : json(curves())) });
    expect(urls).toContain(`${API}pace-curves?type=Run&curves=r.2026-10-20.2026-11-30,r.2025-12-01.2026-11-30`);
    expect(sc.pace_curve_unavailable).toBeUndefined();
    expect(sc.windows[0].bests.length).toBe(2);
  });
  it("each half fails on its own: curve down", async () => {
    const { sc } = await run({}, { curves: () => new Response("boom", { status: 500 }) });
    expect(sc.pace_curve_unavailable).toBe(true);
    expect(sc.windows).toBeUndefined();
    expect(sc.attempts).toEqual([{ query: "type=Run&curves=42d,365d", status: 500 }]);
    expect(sc.efforts_5k.length).toBe(3);
    expect(sc.threshold_pace.pace).toBe("4:54");
  });
  it("each half fails on its own: efforts down (also a network error)", async () => {
    const { sc } = await run({}, { efforts: () => { throw new Error("down"); } });
    expect(sc.efforts_5k_unavailable).toBe(true);
    expect(sc.efforts_5k).toBeUndefined();
    expect(sc.attempts).toEqual([{ query: "oldest=2025-12-01&newest=2026-11-30&type=Run&distances=5000", status: "network error" }]);
    expect(sc.windows.length).toBe(2);
  });
  it("each half fails on its own: settings down", async () => {
    const { sc } = await run({}, { settings: () => new Response("boom", { status: 500 }) });
    expect(sc.threshold_pace_unavailable).toBe(true);
    expect(sc.threshold_pace).toBeUndefined();
    expect(sc.windows.length).toBe(2);
    expect(sc.efforts_5k.length).toBe(3);
  });
  it("everything down still answers (never an error)", async () => {
    const bad = () => new Response("boom", { status: 500 });
    const { sc } = await run({}, { curves: bad, efforts: bad, settings: bad });
    expect([sc.pace_curve_unavailable, sc.efforts_5k_unavailable, sc.threshold_pace_unavailable]).toEqual([true, true, true]);
  });
  it("caches each good half for 1 hour and never caches a failure", async () => {
    const cache = fakeCache();
    const first = await run({}, {}, cache);
    const bad = () => new Response("boom", { status: 500 });
    const second = await run({}, { curves: bad, efforts: bad, settings: bad }, cache);
    expect(first.urls.length).toBe(3);
    expect(second.urls.length).toBe(0);
    expect(second.sc.windows.length).toBe(2);
    expect(second.sc.efforts_5k.length).toBe(3);
    expect(second.sc.threshold_pace.pace).toBe("4:54");
    const keys = [...cache.store.keys()];
    expect(keys.filter((k) => k.includes("runpace.cache.invalid")).length).toBe(2);
    for (const k of keys.filter((k) => k.includes("runpace"))) expect(cache.store.get(k)!.headers.get("Cache-Control")).toContain("max-age=3600");

    const cache2 = fakeCache();
    await run({}, { curves: bad, efforts: bad }, cache2);
    expect([...cache2.store.keys()].filter((k) => k.includes("runpace")).length).toBe(0);
  });
});
