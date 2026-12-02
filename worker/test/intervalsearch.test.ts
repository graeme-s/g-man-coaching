// find_similar_efforts: request URL, rows, local re-check, duplicates, validation, cache, fallbacks (fake data shaped from Activity / Interval, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { similarEffortsOutput, similarEffortsTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-12-02T12:00:00Z");
const URL20 = "https://intervals.icu/api/v1/athlete/i0/activities/interval-search?minSecs=1080&maxSecs=1500&minIntensity=90&maxIntensity=110&limit=20";

// An array of Activity, as the spec says. icu_intervals is the UNCONFIRMED part.
const answer = () => [
  { id: "a1", start_date_local: "2026-11-20T07:00:00", start_date: "2026-11-20T07:00:00Z", name: "FTP test", type: "VirtualRide", icu_ftp: 260, elapsed_time: 3600,
    icu_intervals: [
      { moving_time: 1200, average_watts: 262, intensity: 101, average_heartrate: 163 },
      { moving_time: 300, average_watts: 150, intensity: 58, average_heartrate: 120 }, // outside the asked range: dropped
    ] },
  { id: "a0", start_date_local: "2026-09-01T07:00:00", name: "The Grade", type: "VirtualRide", icu_ftp: 250,
    icu_intervals: [{ moving_time: 1260, average_watts: 240, intensity: 96, average_heartrate: 158 }] },
  { id: "a2", start_date_local: "2026-11-25T18:00:00", name: "Spiral Summit", type: "VirtualRide" }, // no intervals returned
];
const fakeCache = () => {
  const store = new Map<string, Response>();
  return { store, match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as any;
};
const run = async (args: any = {}, respond: (url: string) => Response | Promise<Response> = () => new Response(JSON.stringify(answer())), cache: any = null) => {
  const urls: string[] = [];
  const res: any = await similarEffortsTool(env, args, async (u: string) => { urls.push(u); return respond(u); }, NOW, cache);
  if (res.isError) return { res, sc: undefined as any, urls };
  expect(() => z.object(similarEffortsOutput).parse(res.structuredContent)).not.toThrow();
  return { res, sc: res.structuredContent, urls };
};

describe("find_similar_efforts", () => {
  it("makes ONE request with the defaults and returns rows newest first with their matching intervals", async () => {
    const { sc, urls } = await run();
    expect(urls).toEqual([URL20]);
    expect(sc.query).toEqual({ min_minutes: 18, max_minutes: 25, min_pct_ftp: 90, max_pct_ftp: 110, limit: 20 });
    expect(sc.efforts.map((e: any) => e.id)).toEqual(["a2", "a1", "a0"]);
    expect(sc.efforts[1]).toEqual({ id: "a1", date: "2026-11-20", name: "FTP test", type: "VirtualRide", ftp: 260,
      intervals: [{ duration_secs: 1200, avg_watts: 262, intensity_pct: 101, avg_hr: 163 }] });
    expect(sc.efforts[0].intervals).toBeUndefined();
    expect(sc.intervals_not_returned).toBeUndefined(); // some rows had intervals
  });
  it("converts minutes to seconds and passes the optional parameters", async () => {
    const { urls } = await run({ min_minutes: 4.5, max_minutes: 6, min_pct_ftp: 105, max_pct_ftp: 130, type: "POWER", min_reps: 3, max_reps: 6, limit: 99 });
    expect(urls[0]).toBe("https://intervals.icu/api/v1/athlete/i0/activities/interval-search?minSecs=270&maxSecs=360&minIntensity=105&maxIntensity=130&type=POWER&minReps=3&maxReps=6&limit=50");
  });
  it("rejects bad inputs without calling intervals.icu", async () => {
    for (const bad of [{ min_minutes: 30, max_minutes: 20 }, { min_pct_ftp: 120, max_pct_ftp: 100 }, { min_minutes: 0 }, { max_minutes: 241 }, { min_pct_ftp: 39 }, { max_pct_ftp: 201 }, { min_reps: 5, max_reps: 2 }]) {
      const { res, urls } = await run(bad);
      expect(res.isError).toBe(true);
      expect(urls.length).toBe(0);
    }
  });
  it("flags intervals_not_returned when no row carries intervals, and an empty answer is an empty list", async () => {
    const a = await run({}, () => new Response(JSON.stringify([{ id: "x", start_date_local: "2026-11-01T07:00:00", name: "Ride", type: "Ride" }])));
    expect(a.sc.intervals_not_returned).toBe(true);
    const b = await run({}, () => new Response("[]"));
    expect(b.sc.efforts).toEqual([]);
    expect(b.sc.interval_search_unavailable).toBeUndefined();
  });
  it("marks a probable duplicate (HealthFit copy overlapping the original) with no extra request", async () => {
    const list = [
      { id: "z1", start_date: "2026-11-20T07:00:00Z", start_date_local: "2026-11-20T07:00:00", elapsed_time: 3600, source: "ZWIFT", stream_types: ["time", "watts", "latlng", "heartrate"], name: "FTP test" },
      { id: "z2", start_date: "2026-11-20T07:00:30Z", start_date_local: "2026-11-20T07:00:30", elapsed_time: 3590, source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"], name: "FTP test" },
    ];
    const { sc, urls } = await run({}, () => new Response(JSON.stringify(list)));
    expect(urls.length).toBe(1);
    const copy = sc.efforts.find((e: any) => e.id === "z2");
    expect(copy.probable_duplicate_of).toBe("z1");
    expect(sc.efforts.find((e: any) => e.id === "z1").probable_duplicate_of).toBeUndefined();
  });
  it("falls back to interval_search_unavailable (never an error) on a failure, and does not cache it", async () => {
    const cache = fakeCache();
    const { sc } = await run({}, () => new Response("boom", { status: 500 }), cache);
    expect(sc.interval_search_unavailable).toBe(true);
    expect(sc.attempts).toEqual([{ query: URL20.split("?")[1], status: 500 }]);
    expect(sc.efforts).toBeUndefined();
    expect(cache.store.size).toBe(0);
    expect((await run({}, () => { throw new Error("down"); })).sc.interval_search_unavailable).toBe(true);
    expect((await run({}, () => new Response('{"oops":1}'))).sc.interval_search_unavailable).toBe(true);
  });
  it("caches a good answer for 1 hour, keyed by every input", async () => {
    const cache = fakeCache();
    const first = await run({}, undefined, cache);
    const second = await run({}, () => new Response("boom", { status: 500 }), cache);
    expect(first.urls.length).toBe(1);
    expect(second.urls.length).toBe(0);
    expect(second.sc.efforts.length).toBe(3);
    const key = [...cache.store.keys()][0];
    expect(key).toContain("minSecs=1080&maxSecs=1500&minIntensity=90&maxIntensity=110");
    expect(cache.store.get(key)!.headers.get("Cache-Control")).toContain("max-age=3600");
    await run({ type: "HR" }, undefined, cache); // a different input is a different key
    expect(cache.store.size).toBe(2);
  });
});
