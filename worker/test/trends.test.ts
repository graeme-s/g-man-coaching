// Trends tests: pure functions, getTrends (injected fetch), the HTTP mode and the MCP tool handler.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index";
import { toolDescriptions, trendsOutput, trendsTool } from "../src/tools";
import {
  buildMetric, change, computeForm, direction, eftpFromActivities, extractEftp, getTrends, parseMetrics, rollingAverage, stepSeries,
} from "../src/trends";

const NOW = new Date("2026-06-15T12:00:00Z");
const fakeEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

// Wellness records for the 40 days up to NOW (made-up data). Weight falls 0.1 kg a day; every 5th day is missing.
function records() {
  const out: any[] = [];
  for (let i = 39; i >= 0; i--) {
    const id = new Date(NOW.getTime() - i * 86400000).toISOString().slice(0, 10);
    if (i % 5 === 4) continue;
    out.push({
      id, weight: 80 - (40 - i) * 0.1, hrvSDNN: 60, ctl: 40, atl: 50, restingHR: 50, sleepSecs: 27000,
      sportInfo: i < 10 ? [{ type: "Run", eftp: 300 }, { type: "Ride", eftp: 250 }] : [],
    });
  }
  return out;
}
function fakeFetch(body: any = records()) {
  const urls: string[] = [];
  return { urls, fn: async (url: string) => (urls.push(url), new Response(JSON.stringify(body))) };
}

describe("rollingAverage", () => {
  it("averages the available values in a 7-day window", () => {
    const r = rollingAverage([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(r[3]).toBe(2.5); // first 4 values
    expect(r[6]).toBe(4); // 1..7
    expect(r[7]).toBe(5); // 2..8
  });
  it("is null with fewer than 4 values", () => {
    expect(rollingAverage([1, 2, 3, 4])).toEqual([null, null, null, 2.5]);
  });
  it("skips gaps but still needs 4 real values", () => {
    const r = rollingAverage([1, null, 3, null, 5, null, 7]);
    expect(r[4]).toBeNull(); // only 3 values so far
    expect(r[6]).toBe(4); // 1,3,5,7
    expect(rollingAverage([null, null, null, null, null, null, null])[6]).toBeNull();
  });
});

describe("stepSeries", () => {
  it("carries the last known value forward and leaves the start null", () => {
    expect(stepSeries([null, 250, null, null, 260, null])).toEqual([null, 250, 250, 250, 260, 260]);
  });
});

describe("change and direction", () => {
  it("change is null when either side is missing", () => {
    expect(change(5, 3)).toBe(2);
    expect(change(null, 3)).toBeNull();
    expect(change(5, null)).toBeNull();
  });
  it("is flat inside the threshold, up or down outside it", () => {
    expect(direction("weight", 0.5, 80)).toBe("flat");
    expect(direction("weight", -0.5, 80)).toBe("flat");
    expect(direction("weight", 0.6, 80)).toBe("up");
    expect(direction("weight", -0.6, 80)).toBe("down");
    expect(direction("ctl", 3, 40)).toBe("flat");
    expect(direction("form", -6, 0)).toBe("down");
    expect(direction("sleepSecs", 1300, 27000)).toBe("up");
    expect(direction("hrv", null, null)).toBeNull();
  });
  it("uses a relative 2% threshold for eftp", () => {
    expect(direction("eftp", 5, 250)).toBe("flat"); // limit 5 W
    expect(direction("eftp", 6, 250)).toBe("up");
    expect(direction("eftp", -6, 250)).toBe("down");
    expect(direction("eftp", 6, null)).toBeNull();
  });
});

describe("form and eftp extraction", () => {
  it("form is ctl - atl, null if either is missing", () => {
    expect(computeForm(40, 55)).toBe(-15);
    expect(computeForm(null, 55)).toBeNull();
  });
  it("eftp prefers Ride, then any numeric entry, else null", () => {
    expect(extractEftp([{ type: "Run", eftp: 300 }, { type: "Ride", eftp: 250 }])).toBe(250);
    expect(extractEftp([{ type: "Run", eftp: 300 }, { type: "Swim", eftp: null }])).toBe(300);
    expect(extractEftp([{ type: "Ride", eftp: null }])).toBeNull();
    expect(extractEftp(undefined)).toBeNull();
  });
});

describe("buildMetric", () => {
  it("returns only the window and computes changes on the rolling average for noisy metrics", () => {
    const dates = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const raw = Array.from({ length: 40 }, (_, i) => 100 - i); // falls 1 per day
    const m = buildMetric("weight", dates, raw, 7);
    expect(m.series).toHaveLength(33);
    expect(m.series[0].date).toBe("d7");
    expect(m.rolling7![0].value).toBe(96); // mean of 100..94, valid thanks to the padding
    expect(m.current).toBe(61);
    expect(m.avg7).toBe(64);
    expect(m.change7d).toBe(-7);
    expect(m.change28d).toBe(-28);
    expect(m.direction).toBe("down");
  });
  it("eftp is a step series with no rolling7", () => {
    const m = buildMetric("eftp", ["a", "b", "c", "d"], [null, 250, null, null], 0);
    expect(m.series.map((p) => p.value)).toEqual([null, 250, 250, 250]);
    expect(m.rolling7).toBeUndefined();
    expect(m.current).toBe(250);
  });
  it("is all null when there is no data", () => {
    const m = buildMetric("eftp", ["a", "b"], [null, null], 0);
    expect(m).toMatchObject({ current: null, avg7: null, change7d: null, change28d: null, direction: null });
  });
});

describe("parseMetrics", () => {
  it("defaults to all, de-duplicates and rejects unknown names", () => {
    expect(parseMetrics(undefined)).toHaveLength(11);
    expect(parseMetrics(["hrv", "weight", "hrv"])).toEqual(["weight", "hrv"]);
    expect(() => parseMetrics(["weight", "bogus"])).toThrow(/bogus/);
  });
});

describe("getTrends", () => {
  it("makes one wellness call (plus one activities call for eftp) with 7 extra days, and returns only the window", async () => {
    const f = fakeFetch();
    const t = await getTrends(fakeEnv, { days: 30 }, NOW, f.fn, null);
    expect(f.urls.sort()).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/activities?oldest=2026-05-10&newest=2026-06-15",
      "https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-05-10&newest=2026-06-15",
    ]);
    const noEftp = fakeFetch();
    await getTrends(fakeEnv, { days: 30, metrics: ["weight"] }, NOW, noEftp.fn, null);
    expect(noEftp.urls).toEqual(["https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-05-10&newest=2026-06-15"]);
    expect(t).toMatchObject({ days: 30, from: "2026-05-17", to: "2026-06-15" });
    expect(t.metrics.weight!.series).toHaveLength(30);
    expect(t.metrics.weight!.series.some((p) => p.value === null)).toBe(true);
    expect(t.metrics.hrv!.current).toBe(60); // hrvSDNN fallback
    expect(t.metrics.form!.current).toBe(-10);
    expect(t.metrics.ctl!.rolling7).toBeUndefined();
    expect(t.metrics.eftp!.current).toBe(250);
    expect(t.metrics.eftp!.source).toContain("FALLBACK"); // no activity had icu_rolling_ftp
    expect(t.metrics.eftp!.series[0].value).toBeNull(); // nothing known yet at the start
  });
  it("hrv uses hrv first, then hrv4TrainingHRV, then hrvSDNN (same order as the snapshot)", async () => {
    const hrvOf = async (rec: any) =>
      (await getTrends(fakeEnv, { days: 3, metrics: ["hrv"] }, NOW, fakeFetch([{ id: "2026-06-15", ...rec }]).fn, null))
        .metrics.hrv!.current;
    expect(await hrvOf({ hrv: 80, hrv4TrainingHRV: 70, hrvSDNN: 60 })).toBe(80);
    expect(await hrvOf({ hrv4TrainingHRV: 70, hrvSDNN: 60 })).toBe(70);
    expect(await hrvOf({ hrvSDNN: 60 })).toBe(60);
  });
  it("counts days in the athlete's timezone (23:30 UTC in summer is the next day in London)", async () => {
    const f = fakeFetch([]);
    const t = await getTrends(fakeEnv, { days: 3 }, new Date("2026-06-15T23:30:00Z"), f.fn, null);
    expect(t.to).toBe("2026-06-16");
    expect(f.urls[0]).toContain("newest=2026-06-16");
    const winter = await getTrends(fakeEnv, { days: 3 }, new Date("2026-01-15T23:30:00Z"), fakeFetch([]).fn, null);
    expect(winter.to).toBe("2026-01-15");
  });
  it("clamps days and defaults to 90", async () => {
    expect((await getTrends(fakeEnv, { days: 9999 }, NOW, fakeFetch().fn, null)).days).toBe(365);
    expect((await getTrends(fakeEnv, {}, NOW, fakeFetch().fn, null)).days).toBe(90);
  });
  it("eftp is all null when no sportInfo has one", async () => {
    const t = await getTrends(fakeEnv, { days: 10, metrics: ["eftp"] }, NOW, fakeFetch([{ id: "2026-06-14", ctl: 1 }]).fn, null);
    expect(Object.keys(t.metrics)).toEqual(["eftp"]);
    expect(t.metrics.eftp!.series.every((p) => p.value === null)).toBe(true);
  });
  it("uses the cache on the second call", async () => {
    const store = new Map<string, Response>();
    const cache = {
      match: async (r: Request) => store.get(r.url)?.clone(),
      put: async (r: Request, res: Response) => void store.set(r.url, res),
    };
    const f = fakeFetch();
    const a = await getTrends(fakeEnv, { days: 20, metrics: ["weight", "hrv"] }, NOW, f.fn, cache);
    const b = await getTrends(fakeEnv, { days: 20, metrics: ["hrv", "weight"] }, NOW, f.fn, cache);
    expect(f.urls).toHaveLength(1);
    expect(b).toEqual(a);
  });
});

describe("GET /?mode=trends", () => {
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://example.com${path}`, init), env as any, {} as ExecutionContext);
  afterEach(() => vi.restoreAllMocks());

  it("returns trends for the chosen metrics with CORS", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(records())));
    const res = await call("/?mode=trends&days=61&metrics=weight,hrv", { headers: { Origin: "https://graeme-s.github.io" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://graeme-s.github.io");
    const body: any = await res.json();
    expect(body.days).toBe(61);
    expect(Object.keys(body.metrics)).toEqual(["weight", "hrv"]);
    expect(body.metrics.weight.rolling7).toBeDefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it("clamps days to 1-365 (default 90)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("[]"));
    const days = async (q: string) => ((await (await call(`/?mode=trends&metrics=ctl${q}`)).json()) as any).days;
    expect(await days("&days=0")).toBe(1);
    expect(await days("&days=9999")).toBe(365);
    expect(await days("")).toBe(90);
  });
  it("returns 502 when intervals.icu fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("x", { status: 500 }));
    const res = await call("/?mode=trends&metrics=ctl&days=5");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "intervals.icu returned 500" });
  });
  it("returns 400 for an unknown metric", async () => {
    const res = await call("/?mode=trends&metrics=weight,bogus");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain("bogus");
  });
});

describe("get_trends tool", () => {
  it("returns structuredContent matching its schema plus the same JSON as text", async () => {
    const res: any = await trendsTool(fakeEnv, { days: 14, metrics: ["weight", "form"] }, fakeFetch().fn, NOW, null);
    expect(res.isError).toBeUndefined();
    expect(() => z.object(trendsOutput).parse(res.structuredContent)).not.toThrow();
    expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
    expect(Object.keys(res.structuredContent.metrics)).toEqual(["weight", "form"]);
  });
  it("reports a bad metric as a tool error", async () => {
    const res: any = await trendsTool(fakeEnv, { metrics: ["nope"] }, fakeFetch().fn, NOW, null);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("nope");
  });
  it("description explains metrics, units, smoothing and direction", () => {
    const d = toolDescriptions.get_trends;
    for (const w of ["kg", "ms", "bpm", "seconds", "W", "rolling", "step series", "already smoothed", "direction", "flat", "CTL", "ATL", "Form"]) {
      expect(d).toContain(w);
    }
  });
});

describe("ramp and steps", () => {
  it("ramp is flat within +/-1 per week, up or down beyond it", () => {
    expect(direction("ramp", 1, 5)).toBe("flat");
    expect(direction("ramp", -1, 5)).toBe("flat");
    expect(direction("ramp", 1.1, 5)).toBe("up");
    expect(direction("ramp", -1.1, 5)).toBe("down");
  });
  it("steps is flat within +/-1,000 per day, up or down beyond it", () => {
    expect(direction("steps", 1000, 8000)).toBe("flat");
    expect(direction("steps", -1000, 8000)).toBe("flat");
    expect(direction("steps", 1001, 8000)).toBe("up");
    expect(direction("steps", -1500, 8000)).toBe("down");
  });
  it("steps gets a 7-day rolling average and compares averages; ramp does not", () => {
    const dates = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const raw = Array.from({ length: 40 }, (_, i) => 5000 + i * 100);
    const m = buildMetric("steps", dates, raw, 7);
    expect(m.rolling7![0].value).toBe(5400); // mean of days 1..7 (needs the padding)
    expect(m.avg7).toBe(8600); // latest window: days 33..39
    expect(m.change28d).toBe(2800);
    expect(m.direction).toBe("up");
    expect(buildMetric("ramp", dates, raw, 7).rolling7).toBeUndefined();
  });
  it("reads rampRate and steps from wellness records", async () => {
    const recs = [{ id: "2026-06-15", rampRate: 2.5, steps: 9000 }];
    const t = await getTrends(fakeEnv, { days: 3, metrics: ["ramp", "steps"] }, NOW, fakeFetch(recs).fn, null);
    expect(t.metrics.ramp!.current).toBe(2.5);
    expect(t.metrics.steps!.current).toBe(9000);
  });
});

describe("eftp from activities", () => {
  const ride = (o: any) => ({ type: "Ride", icu_rolling_ftp: 248, start_date_local: "2026-06-10T08:00:00", ...o });
  const dates = ["2026-06-09", "2026-06-10", "2026-06-11", "2026-06-12"];

  it("takes the latest cycling activity of the day, ignoring other types and missing values", () => {
    const { values } = eftpFromActivities([
      ride({ icu_rolling_ftp: 240 }),
      ride({ type: "VirtualRide", icu_rolling_ftp: 250, start_date_local: "2026-06-10T18:00:00" }),
      { type: "Run", icu_rolling_ftp: 999, start_date_local: "2026-06-10T19:00:00" },
      ride({ icu_rolling_ftp: undefined, start_date_local: "2026-06-12T09:00:00" }),
    ], dates);
    expect(values).toEqual([null, 250, null, null]);
  });
  it("skips duplicates (a HealthFit copy)", () => {
    const original = ride({ id: "a", source: "ZWIFT", stream_types: ["watts", "latlng"], start_date_local: "2026-06-10T08:00:00", start_date: "2026-06-10T07:00:00Z", elapsed_time: 3600, icu_rolling_ftp: 248 });
    const copy = ride({ id: "b", oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"], start_date_local: "2026-06-10T08:01:00", start_date: "2026-06-10T07:01:00Z", elapsed_time: 3600, icu_rolling_ftp: 199 });
    expect(eftpFromActivities([original, copy], dates).values[1]).toBe(248);
  });
  it("getTrends uses them, carries the value forward and in from the padding, and names the source", async () => {
    const acts = [
      ride({ start_date_local: "2026-06-10T08:00:00", icu_rolling_ftp: 240 }), // before the 5-day window, inside padding
      ride({ start_date_local: "2026-06-14T08:00:00", icu_rolling_ftp: 248 }),
    ];
    const fn = async (url: string) => new Response(JSON.stringify(url.includes("/activities") ? acts : records()));
    const t = await getTrends(fakeEnv, { days: 5, metrics: ["eftp"] }, NOW, fn, null);
    const e = t.metrics.eftp!;
    expect(e.series.map((p) => [p.date, p.value])).toEqual([
      ["2026-06-11", 240], ["2026-06-12", 240], ["2026-06-13", 240], ["2026-06-14", 248], ["2026-06-15", 248],
    ]);
    expect(e.current).toBe(248);
    expect(e.source).toBe("activities.icu_rolling_ftp");
    expect(e.direction).toBeNull(); // not 28 days of history
  });
  it("falls back to sportInfo, flagged, when no activity has a value", async () => {
    const t = await getTrends(fakeEnv, { days: 5, metrics: ["eftp"] }, NOW, async (url: string) =>
      new Response(JSON.stringify(url.includes("/activities") ? [] : records())), null);
    expect(t.metrics.eftp!.current).toBe(250);
    expect(t.metrics.eftp!.source).toMatch(/FALLBACK/);
  });
});
