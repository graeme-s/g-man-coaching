// Run with `npm run bench` (not part of `npm test`; CI runs it in the non-blocking `bench` job).
// CPU benchmark for get_weekly_summary: 26 weeks, ~190 activities (a busy athlete, ~25% HealthFit copies).
// performance.now() on a dev machine only approximates Workers CPU time. Prints the numbers; the limit asserted
// is generous (the Workers free plan allows 10 ms CPU per request; real Workers CPU is not measurable here).
import { describe, expect, it } from "vitest";
import { weeklyTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-11-30T12:00:00Z");

function fixture() {
  const acts: any[] = [];
  const base = Date.parse("2026-06-08T06:00:00Z"); // Monday, 26 weeks before NOW's week
  for (let d = 0; d < 26 * 7; d++) {
    const day = base + d * 86_400_000;
    const n = d % 7 === 6 ? 0 : 1 + (d % 3 === 0 ? 1 : 0); // about 1.2 activities a day
    for (let k = 0; k < n; k++) {
      const start = new Date(day + k * 4 * 3_600_000).toISOString().slice(0, 19);
      const indoor = (d + k) % 2 === 0;
      acts.push({
        id: `a${d}_${k}`, name: `Session ${d}`, type: k === 1 ? "WeightTraining" : indoor ? "VirtualRide" : d % 5 === 1 ? "Run" : "Ride",
        source: indoor ? "ZWIFT" : "GARMIN_CONNECT", start_date: start + "Z", start_date_local: start,
        moving_time: 3000 + d * 7, elapsed_time: 3100 + d * 7, icu_distance: 25000, icu_training_load: 60,
        stream_types: indoor ? ["time", "watts", "heartrate"] : ["time", "watts", "heartrate", "latlng"],
        icu_zone_times: [1, 2, 3, 4, 5, 6, 7].map((i) => ({ id: `Z${i}`, secs: 300 })), icu_hr_zone_times: [200, 600, 900, 700, 300],
      });
      if (indoor && d % 4 === 0) { // a HealthFit copy
        acts.push({
          id: `h${d}_${k}`, name: "Indoor Cycling", type: "Ride", oauth_client_name: "HealthFit", start_date: start + "Z",
          start_date_local: start, elapsed_time: 3000, moving_time: 3000, icu_training_load: 20, stream_types: ["time", "heartrate"],
        });
      }
    }
  }
  return acts;
}

describe("CPU benchmark (26 weeks)", () => {
  it("runs the whole tool quickly", async () => {
    const acts = fixture();
    const fetchFn = async () => new Response(JSON.stringify(acts));
    await weeklyTool(env, { weeks: 26 }, fetchFn, NOW); // warm-up (JIT, Intl)
    const runs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res: any = await weeklyTool(env, { weeks: 26 }, fetchFn, NOW);
      runs.push(performance.now() - t0);
      expect(res.structuredContent.weeks.length).toBe(26);
    }
    console.log(`weekly summary: ${acts.length} activities, 26 weeks, ms per run (first 5 after warm-up): ${runs.map((r) => r.toFixed(1)).join(", ")}`);
    expect(Math.min(...runs)).toBeLessThan(50); // loose guard, not the 10 ms limit
  });
});
