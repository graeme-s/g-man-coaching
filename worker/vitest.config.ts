import { configDefaults, defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// Timing benchmarks (*.bench.test.ts) assert wall-clock times, which depend on the machine, so
// `npm test` leaves them out. `npm run bench` (BENCH=1) runs only those files.
const benchOnly = process.env.BENCH === "1";

// Runs the tests inside a local simulation of the Cloudflare Workers runtime.
export default defineConfig({
  test: benchOnly
    ? { include: ["**/*.bench.test.ts"] }
    : { exclude: [...configDefaults.exclude, "**/*.bench.test.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Fake values so tests never need real secrets.
        bindings: { INTERVALS_API_KEY: "test-key", INTERVALS_ATHLETE_ID: "i0" },
      },
    }),
  ],
});
