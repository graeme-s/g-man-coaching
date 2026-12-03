// Timeouts on every outbound request. The limit is shrunk to a few ms so tests do not wait 15 s.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchGithubUser } from "../src/auth";
import { TimeoutError, intervalsGet, intervalsGetRoot, setTimeoutOverrideForTests, timedFetch, type FetchFn } from "../src/intervals";
import { guardedWrite } from "../src/writes";

beforeEach(() => setTimeoutOverrideForTests(20));
afterEach(() => { setTimeoutOverrideForTests(undefined); vi.unstubAllGlobals(); });

// A fetch that never answers but gives up when told to abort.
const hangs: FetchFn = (_url, init) =>
  new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
// A fetch that ignores the abort signal entirely.
const ignoresSignal: FetchFn = () => new Promise(() => {});

const iEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i1", WRITE_GROUPS: "thresholds" } as any;

describe("timeouts", () => {
  it("reads time out with a clear message", async () => {
    for (const fn of [hangs, ignoresSignal]) {
      const e: any = await intervalsGet(iEnv, "events", fn).catch((x) => x);
      expect(e).toBeInstanceOf(TimeoutError);
      expect(e.message).toBe("intervals.icu did not answer within 15 s");
      const r: any = await intervalsGetRoot(iEnv, "activity/1", fn).catch((x) => x);
      expect(r).toBeInstanceOf(TimeoutError);
    }
  });
  it("a write times out and says the change may or may not have been made", async () => {
    const req = { method: "PUT", path: "athlete/i1/sport-settings/Ride", body: { ftp: 250 } } as any;
    const e: any = await guardedWrite(iEnv, req, hangs).catch((x) => x);
    expect(e).toBeInstanceOf(TimeoutError);
    expect(e.message).toBe("intervals.icu did not answer within 20 s; the change may or may not have been made");
  });
  it("fake fetches that ignore init still work, and a caller's own signal is kept", async () => {
    expect(await intervalsGet(iEnv, "x", async () => Response.json({ ok: 1 }))).toEqual({ ok: 1 });
    const own = new AbortController();
    const p = timedFetch(hangs, "u", { signal: own.signal }, 1000, "m").catch((x) => x);
    own.abort(new Error("caller gave up"));
    expect((await p).message).toBe("caller gave up");
  });
  it("fetchGithubUser returns undefined when GitHub does not answer", async () => {
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => hangs(url, init)));
    expect(await fetchGithubUser(env as any, "code", "https://example.com/callback")).toBeUndefined();
  });
});
