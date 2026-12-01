import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

// Call the Worker directly with a fake request.
const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://example.com${path}`, init), env as any, {} as ExecutionContext);

describe("GET /health", () => {
  it("returns 200 {ok:true}", async () => {
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("unknown route", () => {
  it("returns 404", async () => {
    expect((await call("/nope")).status).toBe(404);
  });
});

describe("retired data routes", () => {
  afterEach(() => vi.restoreAllMocks());

  it("/ with any ?mode= returns 404, makes no intervals.icu call and contains no health data", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    for (const path of ["/", "/?mode=snapshot", "/?mode=latest", "/?mode=trends", "/?mode=trends&days=30&metrics=weight"]) {
      const res = await call(path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("no longer sends CORS headers for the old GitHub Pages origin", async () => {
    const res = await call("/health", { headers: { Origin: "https://graeme-s.github.io" } });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
