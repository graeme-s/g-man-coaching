// find_similar_efforts: request URL, rows, local re-check, duplicates, validation, cache, fallbacks (fake data shaped from Activity / Interval, no network).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { similarEffortsOutput, similarEffortsTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-12-02T12:00:00Z");
const URL20 = "https://intervals.icu/api/v1/athlete/i0/activities/interval-search?minSecs=900&maxSecs=1800&minIntensity=90&maxIntensity=110&type=POWER&limit=20";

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
// Interval detail (GET /activity/{id}/intervals), shaped from the IntervalsDTO schema. Default: nothing useful, so detail is simply absent.
const DETAIL: Record<string, any> = {
  a1: { icu_intervals: [
    { type: "WORK", label: "Test 1", start_time: 600, moving_time: 1000, average_watts: 255, weighted_average_watts: 257, intensity: 98, average_heartrate: 160 },
    { type: "WORK", label: "Test 2", start_time: 1700, moving_time: 1200, average_watts: 262, weighted_average_watts: 264, intensity: 101, average_heartrate: 163 },
    { type: "WORK", label: "Hard", start_time: 3000, moving_time: 1500, average_watts: 300, weighted_average_watts: 300, intensity: 115, average_heartrate: 170 }, // too intense
    { type: "RECOVERY", moving_time: 1200, average_watts: 400, intensity: 100 },
  ] },
  a0: { icu_intervals: [ // none fits the intensity: the longest in range wins
    { type: "WORK", start_time: 0, moving_time: 960, average_watts: 120, intensity: 50, average_heartrate: 120 },
    { type: "WORK", start_time: 1000, moving_time: 1700, average_watts: 100, intensity: 40, average_heartrate: 118 },
    { type: "WORK", start_time: 2800, moving_time: 100, average_watts: 500, intensity: 200 },
  ] },
  a2: { icu_intervals: [{ type: "WORK", moving_time: 1300, average_watts: 250, intensity: 95 }] },
};
const route = (u: string) => {
  const m = u.match(/\/activity\/([^/]+)\/intervals/);
  if (m) return DETAIL[m[1]] ? new Response(JSON.stringify(DETAIL[m[1]])) : new Response("nope", { status: 404 });
  return new Response(JSON.stringify(answer()));
};
const run = async (args: any = {}, respond: (url: string) => Response | Promise<Response> = route, cache: any = null) => {
  const urls: string[] = [];
  const res: any = await similarEffortsTool(env, args, async (u: string) => { urls.push(u); return respond(u); }, NOW, cache);
  if (res.isError) return { res, sc: undefined as any, urls };
  expect(() => z.object(similarEffortsOutput).parse(res.structuredContent)).not.toThrow();
  return { res, sc: res.structuredContent, urls };
};

describe("find_similar_efforts", () => {
  it("sends type=POWER, minSecs=900 and maxSecs=1800 by default; returns rows newest first, 1 search + 1 detail request per row", async () => {
    const { sc, urls } = await run();
    expect(urls[0]).toBe(URL20);
    expect(urls[0]).toContain("type=POWER");
    expect(urls[0]).toContain("minSecs=900");
    expect(urls[0]).toContain("maxSecs=1800");
    expect(urls.length).toBe(4); // search + 3 rows
    expect(sc.query).toEqual({ min_minutes: 15, max_minutes: 30, min_pct_ftp: 90, max_pct_ftp: 110, type: "POWER", limit: 20, detail_limit: 10 });
    expect(sc.efforts.map((e: any) => e.id)).toEqual(["a2", "a1", "a0"]);
    expect(sc.efforts[1]).toMatchObject({ id: "a1", date: "2026-11-20", name: "FTP test", type: "VirtualRide", ftp: 260,
      intervals: [{ duration_secs: 1200, avg_watts: 262, intensity_pct: 101, avg_hr: 163 }] });
    expect(sc.efforts[0].intervals).toBeUndefined();
    expect(sc.intervals_not_returned).toBeUndefined(); // some rows had intervals
  });
  it("converts minutes to seconds and passes the optional parameters", async () => {
    const { urls } = await run({ min_minutes: 4.5, max_minutes: 6, min_pct_ftp: 105, max_pct_ftp: 130, type: "POWER", min_reps: 3, max_reps: 6, limit: 99, detail_limit: 0 });
    expect(urls[0]).toBe("https://intervals.icu/api/v1/athlete/i0/activities/interval-search?minSecs=270&maxSecs=360&minIntensity=105&maxIntensity=130&type=POWER&minReps=3&maxReps=6&limit=50");
  });
  it("rejects bad inputs without calling intervals.icu", async () => {
    for (const bad of [{ min_minutes: 30, max_minutes: 20 }, { min_pct_ftp: 120, max_pct_ftp: 100 }, { min_minutes: 0 }, { max_minutes: 241 }, { min_pct_ftp: 39 }, { max_pct_ftp: 201 }, { min_reps: 5, max_reps: 2 }]) {
      const { res, urls } = await run(bad);
      expect(res.isError).toBe(true);
      expect(urls.length).toBe(0);
    }
  });
  it("flags intervals_not_returned only when no detail could be added, and an empty answer is an empty list", async () => {
    const a = await run({}, (u) => (/\/activity\/[^/]+\/intervals/.test(u) ? new Response("{}", { status: 404 }) : new Response(JSON.stringify([{ id: "x", start_date_local: "2026-11-01T07:00:00", name: "Ride", type: "Ride" }]))));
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
    const { sc, urls } = await run({ detail_limit: 0 }, () => new Response(JSON.stringify(list)));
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
    expect(first.urls.length).toBe(4);
    expect(second.urls.length).toBe(0);
    expect(second.sc.efforts.length).toBe(3);
    const key = [...cache.store.keys()].find((k) => k.includes("intervalsearch"))!;
    expect(key).toContain("minSecs=900&maxSecs=1800&minIntensity=90&maxIntensity=110&type=POWER");
    expect(cache.store.get(key)!.headers.get("Cache-Control")).toContain("max-age=3600");
    await run({ type: "HR" }, undefined, cache); // a different input is a different key
    expect(cache.store.size).toBeGreaterThan(2);
    const sizeBefore = cache.store.size;
    const other = await run({ detail_limit: 1 }, undefined, cache); // detail_limit is part of the key: the search is made again
    expect(other.urls.some((u) => u.includes("interval-search"))).toBe(true);
    expect(cache.store.size).toBeGreaterThan(sizeBefore);
    expect([...cache.store.keys()].filter((k) => k.includes("intervalsearch")).length).toBe(3);
  });
  it("never caches a failed search or an answer that could not be built", async () => {
    const cache = fakeCache();
    await run({}, () => new Response("boom", { status: 500 }), cache);
    expect(cache.store.size).toBe(0);
  });

  it("an empty result gives efforts [], a note and a concrete wider-search suggestion", async () => {
    const { sc, urls } = await run({}, () => new Response("[]"));
    expect(urls.length).toBe(1);
    expect(sc.efforts).toEqual([]);
    expect(sc.note).toMatch(/no efforts matched/i);
    expect(sc.suggestion).toBe("Try 12-35 min at 85-115% of FTP, or type AUTO.");
    expect(sc.intervals_not_returned).toBeUndefined();
    const auto = await run({ type: "AUTO" }, () => new Response("[]"));
    expect(auto.sc.suggestion).toBe("Try 12-35 min at 85-115% of FTP.");
  });

  it("picks the best interval: in range and intensity, highest watts; recoveries and out-of-range ignored", async () => {
    const { sc } = await run();
    const a1 = sc.efforts.find((e: any) => e.id === "a1");
    // Test 1 (1000 s, 255 W) and Test 2 (1200 s, 262 W) fit; "Hard" is 115% (too intense); RECOVERY ignored.
    expect(a1.best_interval).toEqual({ source: "detected_interval", label: "Test 2", start_secs: 1700, duration_secs: 1200, avg_watts: 262, intensity_pct: 101, avg_hr: 163, np: 264 });
  });
  it("falls back to the longest in-range interval when none fits the intensity", async () => {
    const { sc } = await run();
    const a0 = sc.efforts.find((e: any) => e.id === "a0");
    expect(a0.best_interval).toMatchObject({ start_secs: 1000, duration_secs: 1700, avg_watts: 100 }); // 1700 s beats 960 s; 100 s is out of range
    const a2 = sc.efforts.find((e: any) => e.id === "a2");
    expect(a2.best_interval).toEqual({ source: "detected_interval", duration_secs: 1300, avg_watts: 250, intensity_pct: 95 });
  });
  it("leaves best_interval out when no interval is even the right length", async () => {
    const { sc } = await run({ min_minutes: 60, max_minutes: 90 });
    for (const e of sc.efforts) expect(e.best_interval).toBeUndefined();
  });

  it("detail_limit caps the detail requests; later rows keep the summary and detail_omitted counts them", async () => {
    const { sc, urls } = await run({ detail_limit: 2 });
    expect(urls.length).toBe(3); // 1 search + 2 details
    expect(sc.efforts.map((e: any) => !!e.best_interval)).toEqual([true, true, true].map((_, i) => i < 2)); // newest 2 only
    expect(sc.efforts[2].best_interval).toBeUndefined();
    expect(sc.detail_omitted).toBe(1);
    expect(sc.query.detail_limit).toBe(2);
    const zero = await run({ detail_limit: 0 });
    expect(zero.urls.length).toBe(1);
    expect(zero.sc.detail_omitted).toBe(3);
    expect(zero.sc.efforts.every((e: any) => !e.best_interval)).toBe(true);
    expect((await run({ detail_limit: 99 })).sc.query.detail_limit).toBe(15);
  });
  it("a failed detail fetch marks only that row best_interval_unavailable", async () => {
    const { sc } = await run({}, (u) => (u.includes("/activity/a1/") ? new Response("boom", { status: 500 }) : route(u)));
    const byId = Object.fromEntries(sc.efforts.map((e: any) => [e.id, e]));
    expect(byId.a1.best_interval_unavailable).toBe(true);
    expect(byId.a1.best_interval).toBeUndefined();
    expect(byId.a0.best_interval).toBeDefined();
    expect(byId.a2.best_interval).toBeDefined();
    expect(sc.intervals_not_returned).toBeUndefined();
    expect(sc.interval_search_unavailable).toBeUndefined();
  });
  it("never makes more than 1 + detail_limit requests, even with a full page of matches", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, start_date_local: `2026-10-${String(i + 1).padStart(2, "0")}T07:00:00`, name: `Ride ${i}`, type: "VirtualRide" }));
    const respond = (u: string) => (/\/activity\/[^/]+\/intervals/.test(u) ? new Response(JSON.stringify(DETAIL.a2)) : new Response(JSON.stringify(many)));
    const dflt = await run({}, respond);
    expect(dflt.urls.length).toBeLessThanOrEqual(1 + 10);
    expect(dflt.sc.detail_omitted).toBe(10); // 20 rows (the default limit), 10 detailed
    const big = await run({ detail_limit: 15, limit: 50 }, respond);
    expect(big.urls.length).toBe(16);
    expect(big.sc.detail_omitted).toBe(15); // 30 rows, 15 detailed
  });

  // ---- best-effort fallback (3 Dec): rides whose detected intervals are all too short (e.g. a TTT split into pulls) ----
  const TTT_PULLS = { icu_intervals: [
    { type: "WORK", start_time: 0, moving_time: 240, average_watts: 300, intensity: 115 },
    { type: "WORK", start_time: 400, moving_time: 300, average_watts: 290, intensity: 112 },
  ] };
  const ttt = [{ id: "t1", start_date_local: "2026-12-01T07:00:00", name: "TTT", type: "VirtualRide", icu_ftp: 260, moving_time: 3600 }];
  // Fake answers shaped from Effort (start_index, end_index, average, duration) and Interval (average_heartrate).
  const fbRoute = (o: { efforts?: any[]; stats?: any; list?: any[]; detail?: any; moving?: number; bestStatus?: number } = {}) => (u: string) => {
    if (/\/activity\/[^/]+\/intervals/.test(u)) return new Response(JSON.stringify(o.detail ?? TTT_PULLS));
    if (u.includes("/best-efforts")) return o.bestStatus ? new Response("x", { status: o.bestStatus }) : new Response(JSON.stringify({ efforts: o.efforts ?? [{ start_index: 600, end_index: 1800, average: 251.4, duration: 1200 }] }));
    if (u.includes("/interval-stats")) return o.stats === null ? new Response("x", { status: 500 }) : new Response(JSON.stringify(o.stats ?? { average_heartrate: 158, average_watts: 251, weighted_average_watts: 268.6 }));
    return new Response(JSON.stringify(o.list ?? ttt));
  };
  it("a TTT-like row with only short pulls gets a best_effort at the 20-minute target", async () => {
    const { sc, urls } = await run({}, fbRoute());
    expect(sc.efforts[0].best_interval).toEqual({ source: "best_effort", duration_secs: 1200, start_secs: 600, avg_watts: 251.4, avg_hr: 158, np: 269, intensity_pct: 97 });
    expect(urls.find((u) => u.includes("/best-efforts"))).toContain("stream=watts&duration=1200&count=1");
    expect(urls.some((u) => u.includes("/interval-stats?start_index=600&end_index=1800"))).toBe(true);
    expect(urls.length).toBe(4);
  });
  it("target is the midpoint rounded to a whole minute when 20 is outside the range", async () => {
    const lo = await run({ min_minutes: 30, max_minutes: 40 }, fbRoute());
    expect(lo.urls.find((u) => u.includes("/best-efforts"))).toContain("duration=2100");
    expect(lo.sc.efforts[0].best_interval.duration_secs).toBe(2100);
    const odd = await run({ min_minutes: 5, max_minutes: 10 }, fbRoute({ detail: { icu_intervals: [] } })); // 7.5 -> 8
    expect(odd.sc.efforts[0].best_interval.duration_secs).toBe(480);
  });
  it("gives no best_interval when the ride is too short (no request) or has no power", async () => {
    const short = await run({}, fbRoute({ list: [{ ...ttt[0], moving_time: 1100 }] }));
    expect(short.sc.efforts[0].best_interval).toBeUndefined();
    expect(short.sc.efforts[0].best_interval_unavailable).toBeUndefined();
    expect(short.urls.some((u) => u.includes("/best-efforts"))).toBe(false);
    const none = await run({}, fbRoute({ efforts: [] }));
    expect(none.sc.efforts[0].best_interval).toBeUndefined();
    expect(none.sc.efforts[0].best_interval_unavailable).toBeUndefined();
  });
  it("HR unavailable still gives watts; no ftp means no intensity_pct", async () => {
    const { sc } = await run({}, fbRoute({ stats: null, list: [{ id: "t1", start_date_local: "2026-12-01T07:00:00", name: "TTT", type: "Ride" }] }));
    expect(sc.efforts[0].best_interval).toEqual({ source: "best_effort", duration_secs: 1200, start_secs: 600, avg_watts: 251.4 });
  });
  it("flags outside_intensity_range instead of filtering", async () => {
    const { sc } = await run({}, fbRoute({ efforts: [{ start_index: 0, end_index: 1200, average: 200 }] })); // 77% of 260
    expect(sc.efforts[0].best_interval).toMatchObject({ source: "best_effort", intensity_pct: 77, outside_intensity_range: true });
    const inside = await run({}, fbRoute());
    expect(inside.sc.efforts[0].best_interval.outside_intensity_range).toBeUndefined();
  });
  it("a failed fallback marks only that row best_interval_unavailable and is not cached", async () => {
    const cache = fakeCache();
    const { sc } = await run({}, fbRoute({ bestStatus: 500 }), cache);
    expect(sc.efforts[0].best_interval_unavailable).toBe(true);
    expect(sc.efforts[0].best_interval).toBeUndefined();
    expect([...cache.store.keys()].some((k) => k.includes("intervalsearch"))).toBe(false);
  });
  it("detected-interval rows are unchanged apart from source, and no fallback is requested for them", async () => {
    const { sc, urls } = await run();
    expect(sc.efforts.find((e: any) => e.id === "a1").best_interval).toEqual({ source: "detected_interval", label: "Test 2", start_secs: 1700, duration_secs: 1200, avg_watts: 262, intensity_pct: 101, avg_hr: 163, np: 264 });
    expect(urls.some((u) => u.includes("/best-efforts"))).toBe(false);
  });
  it("worst case request count: 15 detailed fallback rows = 1 + 15 + 30 = 46, within the 50 limit", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, start_date_local: `2026-10-${String(i + 1).padStart(2, "0")}T07:00:00`, name: `TTT ${i}`, type: "VirtualRide", icu_ftp: 260 }));
    const { sc, urls } = await run({ detail_limit: 15, limit: 50 }, fbRoute({ list: many }));
    expect(urls.length).toBe(46);
    expect(urls.length).toBeLessThanOrEqual(50);
    expect(sc.efforts.filter((e: any) => e.best_interval?.source === "best_effort").length).toBe(15);
  });
});
