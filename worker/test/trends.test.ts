// Trends tests: pure functions, getTrends (injected fetch) and the MCP tool handler.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { shiftDate } from "../src/intervals";
import { toolDescriptions, trendsOutput, trendsTool } from "../src/tools";
import {
  buildMetric, change, computeForm, computeTrends, direction, eftpFromActivities, extractEftp, getTrends, parseMetrics, rollingAverage, stepSeries, z2FromActivities,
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

const round = (n: number) => Math.round(n * 100) / 100;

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
    // Noisy metric: mean of the last 7 raw days (64) minus the mean of days -31..-25 (89) / -10..-7 (69.5).
    expect(m.change7d).toBe(-5.5);
    expect(m.change28d).toBe(-25);
    expect(m.direction).toBe("down");
    expect(m.change28d_basis).toEqual({ now_from: "d33", now_to: "d39", now_n: 7, then_from: "d8", then_to: "d14", then_n: 7 });
    expect(m.low_data).toBeUndefined();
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
    expect(parseMetrics(undefined)).toHaveLength(12);
    expect(parseMetrics(["hrv", "weight", "hrv"])).toEqual(["weight", "hrv"]);
    expect(() => parseMetrics(["weight", "bogus"])).toThrow(/bogus/);
  });
});

describe("getTrends", () => {
  it("makes one wellness call (plus one activities call for eftp) with 42 extra days, and returns only the window", async () => {
    const f = fakeFetch();
    const t = await getTrends(fakeEnv, { days: 30 }, NOW, f.fn, null);
    expect(f.urls.sort()).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/activities?oldest=2026-04-05&newest=2026-06-15",
      "https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-04-05&newest=2026-06-15",
    ]);
    const noEftp = fakeFetch();
    await getTrends(fakeEnv, { days: 30, metrics: ["weight"] }, NOW, noEftp.fn, null);
    expect(noEftp.urls).toEqual(["https://intervals.icu/api/v1/athlete/i0/wellness?oldest=2026-04-05&newest=2026-06-15"]);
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

// 62 days ending 30 Nov, weight logged on the real gap pattern: 17-20, 24-27 and 30 Nov, nothing 28 Oct - 16 Nov.
function weightGapSeries() {
  const dates: string[] = [];
  for (let i = 0; i < 62; i++) dates.push(shiftDate("2026-09-30", i)); // 30 Sep .. 30 Nov
  const logged: Record<string, number> = {
    "2026-11-17": 80, "2026-11-18": 80.4, "2026-11-19": 80.2, "2026-11-20": 80.6,
    "2026-11-24": 81, "2026-11-25": 80.8, "2026-11-26": 81.2, "2026-11-27": 81, "2026-11-30": 80.5,
    "2026-10-22": 82.6, "2026-10-24": 82.4, // older data, 37-39 days back (the only data in reach)
  };
  return { dates, raw: dates.map((d) => logged[d] ?? null) };
}

describe("change of noisy metrics from the available days", () => {
  it("weight with gaps: change28d exists, with its basis", () => {
    const { dates, raw } = weightGapSeries();
    const m = buildMetric("weight", dates, raw, 0);
    // The old rule (rolling average 28 days apart) gave null here.
    expect(m.change28d).not.toBeNull();
    expect(m.change28d_basis).toMatchObject({ now_from: "2026-11-24", now_to: "2026-11-30", now_n: 5 });
    // 28 days before 30 Nov is 2 Nov. -31..-25 (30 Oct - 5 Nov) and +-7 days (26 Oct - 9 Nov) are empty,
    // so it falls back to the week 36-42 days back (19-25 Oct): two values, mean 82.5.
    expect(m.change28d_basis).toMatchObject({ then_from: "2026-10-19", then_to: "2026-10-25", then_n: 2 });
    expect(m.change28d).toBe(round(80.9 - 82.5)); // now mean (81+80.8+81.2+81+80.5)/5 = 80.9
    expect(m.direction).toBe("down"); // -1.6 kg is beyond the 0.5 kg flat band
    expect(m.low_data).toBe(true); // "then" has only 2 values
    // avg7 and rolling7 keep their 4-of-7 rule
    expect(m.avg7).toBe(80.9);
  });
  it("widens the 'then' window to +-7 days, then to the week before, and gives up past 42 days", () => {
    const dates = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const last = 59;
    const mk = (offsets: number[]) => dates.map((_, i) => (offsets.includes(i - last) ? 70 : null));
    const withNow = (offsets: number[]) => buildMetric("weight", dates, mk([0, -1, -2, ...offsets]), 0);
    // -33 is outside -31..-25 but inside -35..-21
    expect(withNow([-33]).change28d_basis).toMatchObject({ then_from: "d24", then_to: "d38", then_n: 1 });
    // -40 is only reached by the last fallback (-42..-36)
    expect(withNow([-40]).change28d_basis).toMatchObject({ then_from: "d17", then_to: "d23", then_n: 1 });
    // data only 43+ days back, or only in the 21-42 gap... nothing usable
    expect(withNow([-45]).change28d).toBeNull();
    expect(withNow([-45]).direction).toBeNull();
    expect(withNow([-45]).change28d_basis).toBeUndefined();
  });
  it("is missing when there is no data in the last 14 days", () => {
    const dates = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const raw = dates.map((_, i) => (i === 25 ? 70 : null)); // 34 days back from the last day
    const m = buildMetric("hrv", dates, raw, 0);
    expect(m.change28d).toBeNull();
    expect(m.change7d).toBeNull();
  });
  it("uses the last 14 days as 'now' when the last 7 are empty", () => {
    const dates = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const raw = dates.map((_, i) => (i === 59 - 10 || i === 59 - 30 ? 60 : null));
    const m = buildMetric("hrv", dates, raw, 0);
    expect(m.change28d_basis).toMatchObject({ now_from: "d46", now_to: "d59", now_n: 1, then_n: 1 });
    expect(m.change28d).toBe(0);
  });
  it("low_data is set under 3 values on either side and absent otherwise", () => {
    const dates = Array.from({ length: 60 }, (_, i) => `d${i}`);
    const last = 59;
    // nowN values in the last days, thenN values just before 28 days ago (all inside the first windows)
    const vals = (nowN: number, thenN: number) =>
      dates.map((_, i) => {
        const off = i - last;
        if (off > -nowN && off <= 0) return 60;
        if (off <= -28 && off > -28 - thenN) return 58;
        return null;
      });
    expect(buildMetric("hrv", dates, vals(5, 4), 0).low_data).toBeUndefined();
    expect(buildMetric("hrv", dates, vals(3, 3), 0).low_data).toBeUndefined();
    expect(buildMetric("hrv", dates, vals(2, 4), 0).low_data).toBe(true);
    expect(buildMetric("hrv", dates, vals(5, 2), 0).low_data).toBe(true);
  });
  it("change7d compares 'now' with the days just before the last 7 (+-3, then +-5, never overlapping)", () => {
    const dates = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const last = 39;
    const m = buildMetric("weight", dates, dates.map((_, i) => (i > last - 7 ? 80 : i === last - 8 ? 82 : null)), 0);
    expect(m.change7d).toBe(-2); // 80 now, 82 on day -8 (inside -10..-7)
    const wide = buildMetric("weight", dates, dates.map((_, i) => (i > last - 7 ? 80 : i === last - 12 ? 81 : null)), 0);
    expect(wide.change7d).toBe(-1); // day -12 only found by the +-5 window
    const none = buildMetric("weight", dates, dates.map((_, i) => (i > last - 7 ? 80 : i === last - 13 ? 81 : null)), 0);
    expect(none.change7d).toBeNull();
    // today's own week is never reused as "then"
    expect(buildMetric("weight", dates, dates.map((_, i) => (i > last - 7 ? 80 : null)), 0).change7d).toBeNull();
  });
  it("ctl and eftp keep their exact-day behaviour (no basis, no low_data)", () => {
    const dates = Array.from({ length: 40 }, (_, i) => `d${i}`);
    const ctl = buildMetric("ctl", dates, Array.from({ length: 40 }, (_, i) => 50 + i), 7);
    expect(ctl).toMatchObject({ current: 89, change7d: 7, change28d: 28, direction: "up" });
    expect(ctl.change28d_basis).toBeUndefined();
    expect(ctl.low_data).toBeUndefined();
    const eftp = buildMetric("eftp", dates, dates.map((_, i) => (i === 5 ? 200 : i === 30 ? 250 : null)), 7);
    expect(eftp).toMatchObject({ current: 250, change7d: 0, change28d: 50, direction: "up" });
    expect(eftp.change28d_basis).toBeUndefined();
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
    expect(m.change28d).toBe(2500); // 8600 now minus 6100 (mean of days 8..14)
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

describe("steps exclude today (a partial count)", () => {
  // 50 days of steps ending today: 8000 every completed day, but only 100 so far today.
  const dates = Array.from({ length: 50 }, (_, i) => shiftDate("2026-06-15", i - 49));
  const steps = dates.map((_, i) => (i === 49 ? 100 : 8000));

  it("today stays in the series but not in rolling7, avg7 or the changes", () => {
    const m = buildMetric("steps", dates, steps, 7, true);
    expect(m.series[m.series.length - 1]).toEqual({ date: "2026-06-15", value: 100 });
    expect(m.current).toBe(100);
    expect(m.avg7).toBe(8000);
    expect(m.rolling7![m.rolling7!.length - 1].value).toBeNull();
    expect(m.rolling7![m.rolling7!.length - 2].value).toBe(8000);
    expect(m.change7d).toBe(0);
    expect(m.change28d).toBe(0);
    expect(m.change28d_basis!.now_to).toBe("2026-06-14");
    expect(m.direction).toBe("flat");
  });
  it("without the exclusion the partial count drags the average down (the old behaviour)", () => {
    expect(buildMetric("steps", dates, steps, 7).avg7).toBeLessThan(7000);
  });
  it("computeTrends excludes today for steps only; other metrics still use today", () => {
    const recs = dates.map((id, i) => ({ id, steps: steps[i], restingHR: i === 49 ? 80 : 50 }));
    const t = computeTrends(recs, 30, ["steps", "restingHR"], NOW, undefined, "percent", null);
    expect(t.metrics.steps!.avg7).toBe(8000);
    expect(t.metrics.steps!.series.at(-1)!.value).toBe(100);
    expect(t.metrics.restingHR!.rolling7!.at(-1)!.value).not.toBeNull();
    expect(t.metrics.restingHR!.avg7).toBeGreaterThan(50);
  });
  it("the tool description documents the exclusion", () => {
    expect(toolDescriptions.get_trends).toContain("steps EXCLUDES TODAY");
  });
});

describe("z2_efficiency", () => {
  // Real-shaped rides: Zwift, with a watts stream. Reference values from the coach: 23 Nov 1.34 (8 min), 29 Nov 1.38 (26 min).
  const zwift = (o: any) => ({ id: "x", type: "VirtualRide", source: "ZWIFT", stream_types: ["time", "watts", "heartrate"], icu_power_hr_z2: 1.38, icu_power_hr_z2_mins: 26, start_date_local: "2026-11-29T09:00:00", start_date: "2026-11-29T09:00:00Z", elapsed_time: 3600, ...o });
  const dates = ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-29"];

  it("keeps the 29 Nov ride (26 min) and drops the 23 Nov ride (8 min)", () => {
    const v = z2FromActivities([
      zwift({ id: "a", icu_power_hr_z2: 1.34, icu_power_hr_z2_mins: 8, start_date_local: "2026-11-23T09:00:00", start_date: "2026-11-23T09:00:00Z" }),
      zwift({ id: "b" }),
    ], dates);
    expect(v).toEqual([null, null, null, 1.38]);
  });
  it("needs exactly 20 minutes or more", () => {
    const at = (m: number) => z2FromActivities([zwift({ icu_power_hr_z2_mins: m })], dates)[3];
    expect(at(19)).toBeNull();
    expect(at(20)).toBe(1.38);
  });
  it("ignores rides without power (type and trainer never decide) and duplicates", () => {
    const outdoorNoPower = zwift({ id: "o", type: "VirtualRide", trainer: true, stream_types: ["time", "heartrate", "latlng"], device_watts: null, start_date_local: "2026-11-24T09:00:00", start_date: "2026-11-24T09:00:00Z" });
    const original = zwift({ id: "a" });
    const copy = zwift({ id: "b", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"], icu_power_hr_z2: 9, start_date_local: "2026-11-29T09:01:00", start_date: "2026-11-29T09:01:00Z" });
    expect(z2FromActivities([outdoorNoPower, original, copy], dates)).toEqual([null, null, null, 1.38]);
  });
  it("averages two qualifying rides on one day and skips missing values", () => {
    const v = z2FromActivities([
      zwift({ id: "a", icu_power_hr_z2: 1.3 }),
      zwift({ id: "b", icu_power_hr_z2: 1.4, start_date_local: "2026-11-29T19:00:00", start_date: "2026-11-29T19:00:00Z" }),
      zwift({ id: "c", icu_power_hr_z2: undefined, start_date_local: "2026-11-22T09:00:00", start_date: "2026-11-22T09:00:00Z" }),
    ], dates);
    expect(v).toEqual([null, null, null, 1.35]);
  });
  it("flat band is 0.03: a 0.03 move is flat, 0.04 is up or down", () => {
    expect(direction("z2_efficiency", 0.03, 1.3)).toBe("flat");
    expect(direction("z2_efficiency", -0.03, 1.3)).toBe("flat");
    expect(direction("z2_efficiency", 0.04, 1.3)).toBe("up");
    expect(direction("z2_efficiency", -0.04, 1.3)).toBe("down");
  });
  it("buildMetric: avg7 is the mean of rides in the last 7 days; change uses the available-days method; no rolling7", () => {
    const d = Array.from({ length: 50 }, (_, i) => `d${i}`);
    const raw: (number | null)[] = d.map(() => null);
    raw[49] = 1.4; raw[46] = 1.3; // two rides in the last 7 days
    raw[20] = 1.2; // one ride in the "28 days ago" window (-31..-25 => indices 18..24)
    const m = buildMetric("z2_efficiency", d, raw, 7);
    expect(m.rolling7).toBeUndefined();
    expect(m.current).toBe(1.4);
    expect(m.avg7).toBe(1.35);
    expect(m.change28d).toBe(0.15); // 1.35 - 1.2
    expect(m.direction).toBe("up");
    expect(m.low_data).toBe(true); // fewer than 3 rides on a side
    expect(m.change28d_basis).toMatchObject({ now_n: 2, then_n: 1 });
  });
  it("getTrends returns it (with the shared activities fetch) and leaves the 23 Nov ride out", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    const acts = [
      zwift({ id: "a", icu_power_hr_z2: 1.34, icu_power_hr_z2_mins: 8, start_date_local: "2026-11-23T09:00:00", start_date: "2026-11-23T09:00:00Z" }),
      zwift({ id: "b" }),
    ];
    const urls: string[] = [];
    const fn = async (url: string) => { urls.push(url); return new Response(JSON.stringify(url.includes("/activities") ? acts : [])); };
    const t = await getTrends(fakeEnv, { days: 10, metrics: ["z2_efficiency"] }, now, fn, null);
    const z = t.metrics.z2_efficiency!;
    expect(z.series.find((p) => p.date === "2026-11-29")!.value).toBe(1.38);
    expect(z.series.find((p) => p.date === "2026-11-23")!.value).toBeNull();
    expect(z.current).toBe(1.38);
    expect(z.avg7).toBe(1.38);
    expect(urls.filter((u) => u.includes("/activities"))).toHaveLength(1);
  });
});
