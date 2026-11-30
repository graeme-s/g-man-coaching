import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGithubLogin, handleCallback, isAllowedLogin } from "../src/auth";
import worker from "../src/index";

const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://example.com${path}`, init), env as any, {} as ExecutionContext);

describe("isAllowedLogin", () => {
  it("accepts the allowed login, ignoring case and spaces", () => {
    expect(isAllowedLogin("graeme-s", "graeme-s")).toBe(true);
    expect(isAllowedLogin("Graeme-S", "graeme-s")).toBe(true);
    expect(isAllowedLogin("graeme-s", " GRAEME-S ")).toBe(true);
  });
  it("rejects other logins", () => {
    expect(isAllowedLogin("someone-else", "graeme-s")).toBe(false);
    expect(isAllowedLogin("graeme-s2", "graeme-s")).toBe(false);
    expect(isAllowedLogin("", "graeme-s")).toBe(false);
  });
  it("rejects everyone when nothing is configured", () => {
    expect(isAllowedLogin("graeme-s", undefined)).toBe(false);
    expect(isAllowedLogin("graeme-s", "")).toBe(false);
    expect(isAllowedLogin(undefined, "")).toBe(false);
  });
});

describe("/mcp requires login", () => {
  it("POST /mcp without a token is 401", async () => {
    const res = await call("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
  });
  it("GET /mcp and sub-paths without a token are 401", async () => {
    expect((await call("/mcp")).status).toBe(401);
    expect((await call("/mcp/sse")).status).toBe(401);
  });
  it("a made-up token is 401", async () => {
    const res = await call("/mcp", { method: "POST", body: "{}", headers: { Authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });
});

describe("OAuth discovery and registration", () => {
  it("publishes authorization server metadata with registration", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as any;
    expect(meta.authorization_endpoint).toBe("https://example.com/authorize");
    expect(meta.token_endpoint).toBe("https://example.com/token");
    expect(meta.registration_endpoint).toBe("https://example.com/register");
  });
  it("publishes protected resource metadata for /mcp", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).resource).toBe("https://example.com/mcp");
  });
  it("lets a client register itself (what claude.ai does)", async () => {
    const res = await call("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as any).client_id).toBeTruthy();
  });
});

describe("login pages", () => {
  it("/authorize with no valid request shows an error page, not a crash", async () => {
    const res = await call("/authorize");
    expect(res.status).toBe(400);
  });
  it("/callback without a matching login attempt is refused", async () => {
    const res = await call("/callback?code=abc&state=nope");
    expect(res.status).toBe(400);
  });
});

// Fake GitHub: answers the two calls fetchGithubLogin makes.
function mockGithub(login: string | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("login/oauth/access_token")) {
        return Response.json(login ? { access_token: "gho_fake" } : { error: "bad_verification_code" });
      }
      if (url.includes("api.github.com/user")) return Response.json({ login });
      return new Response("unexpected", { status: 500 });
    }),
  );
}

describe("GitHub lookup (mocked)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns the login for a good code", async () => {
    mockGithub("Graeme-S");
    expect(await fetchGithubLogin(env as any, "code", "https://example.com/callback")).toBe("Graeme-S");
  });
  it("returns undefined for a bad code", async () => {
    mockGithub(null);
    expect(await fetchGithubLogin(env as any, "bad", "https://example.com/callback")).toBeUndefined();
  });
});

// Full callback: a fake OAUTH_PROVIDER stands in for the library so we can see whether a token is issued.
describe("callback allow-list (mocked GitHub)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const run = async (githubLogin: string) => {
    mockGithub(githubLogin);
    const completeAuthorization = vi.fn(async () => ({ redirectTo: "https://claude.ai/done" }));
    const fakeEnv = {
      ...env,
      ALLOWED_GITHUB_LOGIN: "graeme-s",
      OAUTH_PROVIDER: {
        finishUpstream: async () => ({ request: { scope: [] }, data: undefined, headers: new Headers() }),
        completeAuthorization,
      },
    };
    const res = await handleCallback(new Request("https://example.com/callback?code=c&state=s"), fakeEnv as any);
    return { res, completeAuthorization };
  };

  it("refuses a different GitHub user and issues no token", async () => {
    const { res, completeAuthorization } = await run("mallory");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Not authorised");
    expect(completeAuthorization).not.toHaveBeenCalled();
  });
  it("lets the allowed user through (case-insensitive)", async () => {
    const { res, completeAuthorization } = await run("Graeme-S");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://claude.ai/done");
    expect(completeAuthorization).toHaveBeenCalledOnce();
  });
});
