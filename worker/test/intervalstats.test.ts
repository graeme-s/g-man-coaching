// Interval stats helper (issue #49, reused by #46): seconds -> indices, the call, the mapping.
import { describe, expect, it } from "vitest";
import { getIntervalStats, getIntervalStatsSecs, mapIntervalStats, secondsToIndices } from "../src/intervalstats";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

describe("secondsToIndices", () => {
  it("1 Hz without a time stream: end included, 0..60 s = indices 0..59", () => {
    expect(secondsToIndices(0, 60)).toEqual({ start_index: 0, end_index: 59 });
    expect(secondsToIndices(600, 1800)).toEqual({ start_index: 600, end_index: 1799 });
  });
  it("uses the time stream when given (here every 2 s)", () => {
    const time = Array.from({ length: 100 }, (_, i) => i * 2);
    expect(secondsToIndices(20, 60, time)).toEqual({ start_index: 10, end_index: 29 });
  });
  it("rejects empty or negative windows and a start past the ride", () => {
    expect(secondsToIndices(60, 60)).toBeUndefined();
    expect(secondsToIndices(-1, 60)).toBeUndefined();
    expect(secondsToIndices(500, 600, [0, 1, 2])).toBeUndefined();
  });
});

describe("getIntervalStats", () => {
  const body = { average_heartrate: 160, max_heartrate: 175, decoupling: 3.14159, average_watts: 250, junk: 1 };
  it("calls interval-stats with the indices and maps the numbers", async () => {
    const urls: string[] = [];
    const f = async (u: string) => { urls.push(u); return new Response(JSON.stringify(body)); };
    expect(await getIntervalStats(env, "i1", 10, 69, f)).toEqual({ avg_hr: 160, max_hr: 175, decoupling_pct: 3.1, avg_power_w: 250 });
    expect(urls).toEqual(["https://intervals.icu/api/v1/activity/i1/interval-stats?start_index=10&end_index=69"]);
  });
  it("the seconds form converts first", async () => {
    const urls: string[] = [];
    const f = async (u: string) => { urls.push(u); return new Response(JSON.stringify(body)); };
    await getIntervalStatsSecs(env, "i1", 600, 1800, f);
    expect(urls[0].endsWith("start_index=600&end_index=1799")).toBe(true);
    await expect(getIntervalStatsSecs(env, "i1", 5, 5, f)).rejects.toThrow();
  });
  it("throws on an HTTP error or an odd answer; zero HR is left out", async () => {
    await expect(getIntervalStats(env, "i1", 0, 9, async () => new Response("x", { status: 500 }))).rejects.toThrow();
    await expect(getIntervalStats(env, "i1", 0, 9, async () => new Response("[1]"))).rejects.toThrow();
    expect(mapIntervalStats({ average_heartrate: 0, max_heartrate: 0, average_watts: 200 })).toEqual({ avg_hr: undefined, max_hr: undefined, decoupling_pct: undefined, avg_power_w: 200 });
  });
});
