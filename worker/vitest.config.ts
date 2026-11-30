import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// Runs the tests inside a local simulation of the Cloudflare Workers runtime.
export default defineConfig({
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
