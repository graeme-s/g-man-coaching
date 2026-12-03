// Run with `npm run bench` (not part of `npm test`; CI runs it in the non-blocking `bench` job).
// CPU benchmark for get_power_curve: 90 days of rides (about 110 activities with HealthFit copies), both data paths.
// performance.now() on a dev machine only approximates Workers CPU time (free plan limit: 10 ms). Prints the numbers.
import { describe, expect, it } from "vitest";
import { powerCurveTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z");
// A realistic per-activity curve: 1 s to 2 h, one point per second up to 10 min then sparser (about 900 points).
const SECS = [...Array.from({ length: 600 }, (_, i) => i + 1), ...Array.from({ length: 300 }, (_, i) => 600 + (i + 1) * 24)];

function fixture(withCurves: boolean) {
  const acts: any[] = [];
  for (let d = 0; d < 90; d++) {
    const start = new Date(Date.parse("2026-09-02T06:00:00Z") + d * 86_400_000).toISOString().slice(0, 19);
    if (d % 7 === 6) continue;
    acts.push({
      id: `a${d}`, name: `Ride ${d}`, type: "VirtualRide", source: "ZWIFT", start_date: start + "Z", start_date_local: start,
      moving_time: 3600, elapsed_time: 3700, device_watts: true, stream_types: ["time", "watts", "heartrate", "latlng"],
      ...(withCurves ? { icu_power_curve: { secs: SECS, watts: SECS.map((s) => Math.round(1000 / Math.log(s + 2) + d)) } } : {}),
    });
    if (d % 3 === 0) {
      acts.push({ id: `h${d}`, name: "Indoor Cycling", type: "Ride", oauth_client_name: "HealthFit", start_date: start + "Z",
        start_date_local: start, moving_time: 3600, elapsed_time: 3600, stream_types: ["time", "heartrate"] });
    }
  }
  return acts;
}

describe("CPU benchmark (90 days)", () => {
  for (const withCurves of [true, false]) {
    it(withCurves ? "activities carry curves (1 request)" : "athlete endpoint (2 requests)", async () => {
      const acts = fixture(withCurves);
      const curves = { list: [42, 90].map(() => ({ secs: SECS, watts: SECS.map((s) => 1000 / Math.log(s + 2)), activity_id: SECS.map(() => "a80") })) };
      const fetchFn = async (url: string) => new Response(JSON.stringify(url.includes("power-curves") ? curves : acts));
      await powerCurveTool(env, {}, fetchFn, NOW, null); // warm-up
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res: any = await powerCurveTool(env, {}, fetchFn, NOW, null);
        runs.push(performance.now() - t0);
        expect(res.structuredContent.windows[0].bests.length).toBeGreaterThan(0);
      }
      console.log(`power curve (${withCurves ? "activity curves" : "endpoint"}): ${acts.length} activities, ms per run: ${runs.map((r) => r.toFixed(1)).join(", ")}`);
      expect(Math.min(...runs)).toBeLessThan(50); // loose guard, not the 10 ms limit
    });
  }
});
