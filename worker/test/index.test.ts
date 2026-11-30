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

// /mcp serves personal health data, so it must stay off unless MCP_ENABLED is exactly "true".
describe("/mcp when disabled", () => {
  const callMcp = (e: any, path = "/mcp") =>
    worker.fetch(new Request(`https://example.com${path}`, { method: "POST", body: "{}" }), e, {} as ExecutionContext);

  it("returns 404 when MCP_ENABLED is not set", async () => {
    expect((await callMcp(env)).status).toBe(404);
  });
  it("returns 404 for any value other than \"true\"", async () => {
    for (const v of ["false", "1", "TRUE", ""]) {
      expect((await callMcp({ ...env, MCP_ENABLED: v })).status).toBe(404);
    }
  });
  it("returns 404 for sub-paths too", async () => {
    expect((await callMcp(env, "/mcp/sse")).status).toBe(404);
  });
});
