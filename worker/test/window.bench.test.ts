// CPU benchmark for get_activity_window: a 3 h ride at 1 Hz (10,800 points of time, watts, heartrate, distance).
// Times: JSON.parse of the streams payload + parseStreams + slicing + all the maths. performance.now() on a dev machine
// only approximates Workers CPU time (free plan limit: 10 ms). Prints the numbers.
import { describe, expect, it } from "vitest";
import { getActivityWindow } from "../src/window";
import { getSegments } from "../src/activity";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const N = 3 * 3600;

function payload() {
  const time = Array.from({ length: N }, (_, i) => i);
  const watts = time.map((i) => Math.round(220 + 80 * Math.sin(i / 90) + (i % 7) * 4));
  const heartrate = time.map((i) => Math.round(120 + i / 400 + 10 * Math.sin(i / 300)));
  const distance = time.map((i) => Math.round(i * 9.5 * 10) / 10);
  return JSON.stringify([
    { type: "time", data: time }, { type: "watts", data: watts },
    { type: "heartrate", data: heartrate }, { type: "distance", data: distance },
  ]);
}

describe("CPU benchmark (3 h at 1 Hz)", () => {
  for (const [name, args] of [
    ["seconds, whole ride", { id: "a1" }],
    ["metres, a climb", { id: "a1", unit: "metres" as const, start: 20000, end: 60000 }],
  ] as const) {
    it(name, async () => {
      const body = payload();
      const fetchFn = async () => new Response(body);
      await getActivityWindow(env, args, fetchFn, null); // warm-up
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const r = await getActivityWindow(env, args, fetchFn, null);
        runs.push(performance.now() - t0);
        expect(r.normalised_power_w).toBeGreaterThan(0);
      }
      console.log(`activity window (${name}): ${N} points, payload ${(body.length / 1e6).toFixed(2)} MB, ms per run: ${runs.map((r) => r.toFixed(1)).join(", ")}`);
      expect(Math.min(...runs)).toBeLessThan(100); // loose guard, not the 10 ms limit
    });
  }
});

// get_activity with segments: parse the streams once, then stats for 10 segments of about 10 minutes each.
describe("CPU benchmark: get_activity segments (3 h at 1 Hz, 10 segments)", () => {
  it("segments + streams", async () => {
    const body = payload();
    const segs = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: i, name: `S${i}`, segment_id: i, start_index: 600 + i * 1000, end_index: 1200 + i * 1000 })));
    const fetchFn = async (url: string) => new Response(url.includes("/segments") ? segs : body);
    const raw = { id: "a1", has_segments: true };
    await getSegments(env, raw, fetchFn); // warm-up
    const runs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r: any = await getSegments(env, raw, fetchFn);
      runs.push(performance.now() - t0);
      expect(r.segments).toHaveLength(10);
      expect(r.segments[0].normalised_power_w).toBeGreaterThan(0);
    }
    console.log(`get_activity segments (10 segments): ${N} points, ms per run: ${runs.map((r) => r.toFixed(1)).join(", ")}`);
    expect(Math.min(...runs)).toBeLessThan(100);
  });
});
