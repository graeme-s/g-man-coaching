// get_activity_window: both units, normalised power, decoupling sign, errors, missing streams, both response shapes, cache.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { windowOutput, windowTool, toolDescriptions } from "../src/tools";
import { normalisedPower } from "../src/window";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z");

const range = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
// A 10-minute ride at 1 Hz: 200 W, HR 140 flat, 10 m per second.
const ride = (over: Record<string, (i: number) => number | undefined> = {}, n = 600) => {
  const base: Record<string, (i: number) => number | undefined> = {
    time: (i) => i, watts: () => 200, heartrate: () => 140, distance: (i) => i * 10, ...over,
  };
  return Object.entries(base).flatMap(([type, f]) => (f === undefined ? [] : [{ type, data: range(n, f as any) }]));
};
const call = async (streams: any, args: any, cache: any = null, urls: string[] = []) => {
  const fn = async (url: string) => { urls.push(url); return new Response(JSON.stringify(streams)); };
  return windowTool(env, { id: "a1", ...args }, fn, NOW, cache) as Promise<any>;
};
const okc = async (streams: any, args: any = {}) => {
  const res = await call(streams, args);
  expect(res.isError).toBeUndefined();
  expect(() => z.object(windowOutput).parse(res.structuredContent)).not.toThrow();
  return res.structuredContent;
};
const errText = async (streams: any, args: any) => {
  const res = await call(streams, args);
  expect(res.isError).toBe(true);
  return res.content[0].text as string;
};
const fakeCache = () => {
  const store = new Map<string, Response>();
  return { store, match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as any;
};

describe("windows", () => {
  it("seconds: the whole ride by default, and a slice", async () => {
    const all = await okc(ride());
    expect(all).toMatchObject({ duration_secs: 600, avg_power_w: 200, normalised_power_w: 200, avg_hr: 140, max_hr: 140, power_hr: 1.43 });
    const part = await okc(ride(), { start: 120, end: 300 });
    expect(part).toMatchObject({ start_secs: 120, end_secs: 300, duration_secs: 180, distance_metres: 1790 });
  });

  it("seconds: only the chosen part counts", async () => {
    // 200 W for 5 minutes then 100 W: the first five minutes average 200, the rest 100.
    const s = ride({ watts: (i) => (i < 300 ? 200 : 100) });
    expect((await okc(s, { end: 300 })).avg_power_w).toBe(200);
    expect((await okc(s, { start: 300 })).avg_power_w).toBe(100);
  });

  it("metres: picks the climb by distance", async () => {
    // Distance 10 m per second; 1000 to 3000 m = seconds 100..300 (inclusive of the end sample).
    const s = ride({ watts: (i) => (i >= 100 && i <= 300 ? 300 : 150), heartrate: (i) => 130 + i / 10 });
    const r = await okc(s, { unit: "metres", start: 1000, end: 3000 });
    expect(r.avg_power_w).toBe(300);
    expect(r.start_secs).toBe(100);
    expect(r.duration_secs).toBe(201);
    expect(r.max_hr).toBe(160);
  });

  it("metres without end runs to the finish", async () => {
    const r = await okc(ride(), { unit: "metres", start: 5000 });
    expect(r.end_secs).toBe(600);
  });
});

describe("normalised power", () => {
  it("matches a hand-computed fixture", () => {
    // 30 s at 100 W then 30 s at 200 W. The 31 rolling 30 s averages go 100, 103.33 ... 200 in steps of 3.33;
    // mean of their 4th powers, 4th root = 158.2825 (worked out separately).
    const watts = [...range(30, () => 100), ...range(30, () => 200)];
    expect(normalisedPower(watts)).toBeCloseTo(158.28249, 4);
  });
  it("equals the average when power is constant", async () => {
    const r = await okc(ride({ watts: () => 237 }));
    expect(r.avg_power_w).toBe(237);
    expect(r.normalised_power_w).toBe(237);
  });
  it("is above the average when power varies", async () => {
    const r = await okc(ride({ watts: (i) => (i % 60 < 30 ? 100 : 300) }));
    expect(r.normalised_power_w).toBeGreaterThan(r.avg_power_w);
  });
  it("handles samples that are not 1 s apart (2 s spacing)", async () => {
    const s = ride({ time: (i) => i * 2 }, 300); // still 600 s of ride, 200 W
    const r = await okc(s);
    expect(r.duration_secs).toBe(600);
    expect(r.avg_power_w).toBe(200);
    expect(r.normalised_power_w).toBe(200);
  });
});

describe("decoupling", () => {
  it("is positive when HR drifts up at the same power", async () => {
    const r = await okc(ride({ heartrate: (i) => (i < 300 ? 140 : 154) }));
    expect(r.first_half_power_hr).toBeCloseTo(1.43, 2);
    expect(r.second_half_power_hr).toBeCloseTo(1.3, 2);
    expect(r.decoupling_pct).toBe(9.1); // (140 - 154) / 154 ... = (1.4286 - 1.2987) / 1.4286
  });
  it("is negative when HR falls, and zero when steady", async () => {
    expect((await okc(ride({ heartrate: (i) => (i < 300 ? 150 : 140) }))).decoupling_pct).toBeLessThan(0);
    expect((await okc(ride())).decoupling_pct).toBe(0);
  });
  it("clipping the cooldown changes it", async () => {
    // Steady 140 bpm until 480 s, then a cooldown with falling power and HR.
    const s = ride({ watts: (i) => (i < 480 ? 200 : 80), heartrate: (i) => (i < 480 ? 140 : 110) });
    const full = await okc(s);
    const clipped = await okc(s, { end: 480 });
    expect(clipped.decoupling_pct).toBe(0);
    expect(full.decoupling_pct).not.toBe(0);
  });
});

describe("errors", () => {
  it("window outside the ride", async () => {
    expect(await errText(ride(), { start: 900, end: 1000 })).toMatch(/outside the ride \(0-600 s\)/);
    expect(await errText(ride(), { start: 100, end: 5000 })).toMatch(/outside the ride/);
    expect(await errText(ride(), { unit: "metres", start: 20000, end: 30000 })).toMatch(/outside the ride \(0-5990 m\)/);
  });
  it("end not after start", async () => {
    expect(await errText(ride(), { start: 300, end: 300 })).toMatch(/end must be after start/);
    expect(await errText(ride(), { start: 300, end: 100 })).toMatch(/end must be after start/);
  });
  it("too short", async () => {
    expect(await errText(ride(), { start: 100, end: 130 })).toMatch(/at least 60 s/);
  });
  it("metres without a distance stream", async () => {
    expect(await errText(ride({ distance: undefined as any }), { unit: "metres", start: 0, end: 1000 })).toMatch(/no distance stream/);
  });
  it("intervals.icu errors come through as a tool error", async () => {
    const res: any = await windowTool(env, { id: "a1" }, async () => new Response("no", { status: 404 }), NOW, null);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("404");
  });
});

describe("missing streams", () => {
  it("no power: power fields left out, HR still computed", async () => {
    const r = await okc(ride({ watts: undefined as any }));
    expect(r.avg_hr).toBe(140);
    expect(r.max_hr).toBe(140);
    for (const f of ["avg_power_w", "normalised_power_w", "power_hr", "decoupling_pct"]) expect(r).not.toHaveProperty(f);
  });
  it("no HR: power only", async () => {
    const r = await okc(ride({ heartrate: undefined as any }));
    expect(r.avg_power_w).toBe(200);
    expect(r).not.toHaveProperty("avg_hr");
    expect(r).not.toHaveProperty("decoupling_pct");
  });
});

describe("response shapes", () => {
  it("accepts an object keyed by stream type", async () => {
    const asObject = Object.fromEntries(ride().map((s) => [s.type, s.data]));
    expect((await okc(asObject, { start: 0, end: 300 })).avg_power_w).toBe(200);
    const nested = Object.fromEntries(ride().map((s) => [s.type, { data: s.data }]));
    expect((await okc(nested, { start: 0, end: 300 })).avg_hr).toBe(140);
  });
  it("calls the streams endpoint once", async () => {
    const urls: string[] = [];
    await call(ride(), {}, null, urls);
    expect(urls).toEqual(["https://intervals.icu/api/v1/activity/a1/streams?types=time,watts,heartrate,distance"]);
  });
});

describe("cache", () => {
  it("second identical call is served from the cache; a different window is not", async () => {
    const cache = fakeCache();
    const urls: string[] = [];
    const a = await call(ride(), { start: 0, end: 300 }, cache, urls);
    const b = await call(ride(), { start: 0, end: 300 }, cache, urls);
    expect(urls).toHaveLength(1);
    expect(b.structuredContent.avg_power_w).toBe(a.structuredContent.avg_power_w);
    await call(ride(), { start: 0, end: 301 }, cache, urls);
    await call(ride(), { start: 0, end: 3000, unit: "metres" }, cache, urls);
    expect(urls).toHaveLength(3);
    expect(cache.store.size).toBe(3);
  });
  it("errors are not cached", async () => {
    const cache = fakeCache();
    await call(ride(), { start: 900, end: 1000 }, cache);
    expect(cache.store.size).toBe(0);
  });
});

it("description carries the glossary and the use cases", () => {
  expect(toolDescriptions.get_activity_window).toContain("Units: weight in kg");
  expect(toolDescriptions.get_activity_window).toMatch(/cooldown/);
  expect(toolDescriptions.get_activity_window).toMatch(/climb/);
});
