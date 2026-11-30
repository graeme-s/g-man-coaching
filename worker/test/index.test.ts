import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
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

describe("CORS", () => {
  const allowed = (origin: string) =>
    call("/health", { headers: { Origin: origin } }).then((r) => r.headers.get("Access-Control-Allow-Origin"));

  it("allows the GitHub Pages origin", async () => {
    expect(await allowed("https://graeme-s.github.io")).toBe("https://graeme-s.github.io");
  });
  it("allows localhost on any port", async () => {
    expect(await allowed("http://localhost:5173")).toBe("http://localhost:5173");
  });
  it("does not allow other origins", async () => {
    expect(await allowed("https://evil.example")).toBeNull();
  });
  it("answers preflight requests", async () => {
    const res = await call("/health", { method: "OPTIONS", headers: { Origin: "http://localhost:8080" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });
});
