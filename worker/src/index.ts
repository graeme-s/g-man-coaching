// Entry point of the g-man-coaching Worker.
import OAuthProvider, { type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleAuthRoutes } from "./auth";
import { IntervalsError } from "./intervals";
import { GManMCP } from "./mcp";
import { getLatest, getSnapshot } from "./snapshot";
import { TrendsInputError, clampDays, getTrends } from "./trends";

// The Durable Object class must be exported from the Worker entry point.
export { GManMCP };

export interface Env {
  // Secrets, set with `wrangler secret put` (never stored in the repo).
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  // Athlete's timezone for "today" (plain var in wrangler.toml; defaults to Europe/London).
  TIMEZONE?: string;
  // How form bands are read: "percent" of CTL (default) or "absolute" points (plain var in wrangler.toml).
  FORM_BAND_MODE?: string;
  // Durable Object namespace for MCP sessions (see wrangler.toml).
  MCP_OBJECT: DurableObjectNamespace;
  // Login (see auth.ts). Secrets: set with `wrangler secret put`.
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  // The one GitHub login allowed to use /mcp (plain var in wrangler.toml).
  ALLOWED_GITHUB_LOGIN: string;
  // Where the OAuth library keeps clients, grants and tokens.
  OAUTH_KV: KVNamespace;
  // Helpers injected by the OAuth library (used in auth.ts).
  OAUTH_PROVIDER: OAuthHelpers;
}

// The MCP handler (Streamable HTTP) mounted at /mcp. It is only ever reached through the
// OAuth wrapper at the bottom of this file, which rejects requests without a valid token.
const mcpHandler = GManMCP.serve("/mcp", { binding: "MCP_OBJECT" });

// Browser origins allowed to call this Worker:
// the GitHub Pages site for this repo, plus localhost on any port for development.
const PAGES_ORIGIN = "https://graeme-s.github.io";
const LOCALHOST = /^http:\/\/localhost(:\d+)?$/;

function isAllowedOrigin(origin: string | null): origin is string {
  return origin !== null && (origin === PAGES_ORIGIN || LOCALHOST.test(origin));
}

// Build the CORS headers for a request (empty if the origin is not allowed).
function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!isAllowedOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// Return a JSON response with CORS headers attached.
function json(request: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

// Everything that is not /mcp: login pages plus the original public routes.
const appHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Browser "preflight" check before cross-origin requests.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // /mcp is handled by the OAuth wrapper before we get here. Never serve it from this path.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return json(request, { error: "not found" }, 404);
    }

    // GitHub login pages: /authorize and /callback.
    const authResponse = await handleAuthRoutes(request, env);
    if (authResponse) return authResponse;

    // Simple liveness check.
    if (url.pathname === "/health" && request.method === "GET") {
      return json(request, { ok: true });
    }

    // Data endpoint used by index.html: GET /?mode=snapshot or /?mode=latest (same as the old val).
    if (url.pathname === "/" && request.method === "GET") {
      const mode = url.searchParams.get("mode");
      try {
        if (mode === "snapshot") return json(request, await getSnapshot(env));
        if (mode === "latest") {
          const latest = await getLatest(env);
          if (latest === undefined) return json(request, { error: "no recent activities" }, 404);
          return json(request, latest);
        }
        if (mode === "trends") {
          // days is clamped to 1-365; metrics is a comma-separated list (default: all).
          const days = clampDays(parseInt(url.searchParams.get("days") ?? "", 10));
          const metrics = url.searchParams.get("metrics")?.split(",");
          return json(request, await getTrends(env, { days, metrics }));
        }
        return json(request, { error: "Use ?mode=snapshot or ?mode=latest" }, 400);
      } catch (err) {
        if (err instanceof TrendsInputError) return json(request, { error: err.message }, 400);
        // intervals.icu itself failed (bad key, outage...): 502, message holds only the status code.
        if (err instanceof IntervalsError) return json(request, { error: err.message }, 502);
        return json(request, { error: (err as Error).message }, 500);
      }
    }

    return json(request, { error: "not found" }, 404);
  },
};

// The OAuth wrapper. It serves the OAuth endpoints itself (metadata, /register, /token) and
// requires a valid access token for /mcp (401 otherwise). Everything else goes to appHandler.
// The library needs the full public URL of /mcp, so we build it from the request's own origin
// (once per origin) instead of hard-coding the workers.dev subdomain.
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler: appHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register", // lets claude.ai register itself
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "G Man Coaching" },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
};
