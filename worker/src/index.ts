// Entry point of the g-man-coaching Worker.
import OAuthProvider, { type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleAuthRoutes } from "./auth";
import { GManMCP } from "./mcp";
import { UndoLog } from "./undolog";

// The Durable Object class must be exported from the Worker entry point.
export { GManMCP, UndoLog };

export interface Env {
  // Secrets, set with `wrangler secret put` (never stored in the repo).
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  // Athlete's timezone for "today" (plain var in wrangler.toml; defaults to Europe/London).
  TIMEZONE?: string;
  // How form bands are read: "percent" of CTL (default) or "absolute" points (plain var in wrangler.toml).
  FORM_BAND_MODE?: string;
  // Which write groups are switched on: comma list of thresholds, calendar, notes, plan, wellness. Ships empty (plain var in wrangler.toml).
  WRITE_GROUPS?: string;
  // Durable Object namespace for MCP sessions (see wrangler.toml).
  MCP_OBJECT: DurableObjectNamespace;
  // Durable Object namespace for the undo log (class UndoLog, SQLite-backed; see undolog.ts and wrangler.toml).
  UNDO_LOG: DurableObjectNamespace<UndoLog>;
  // Login (see auth.ts). Secrets: set with `wrangler secret put`.
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  // The one GitHub login allowed to use /mcp (plain var in wrangler.toml).
  ALLOWED_GITHUB_LOGIN: string;
  // The numeric GitHub user id of that same account (plain var in wrangler.toml). Must match too.
  ALLOWED_GITHUB_ID: string;
  // Where the OAuth library keeps clients, grants and tokens.
  OAUTH_KV: KVNamespace;
  // Helpers injected by the OAuth library (used in auth.ts).
  OAUTH_PROVIDER: OAuthHelpers;
}

// The MCP handler (Streamable HTTP) mounted at /mcp. It is only ever reached through the
// OAuth wrapper at the bottom of this file, which rejects requests without a valid token.
const mcpHandler = GManMCP.serve("/mcp", { binding: "MCP_OBJECT" });

// Return a JSON response.
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Everything that is not /mcp: the GitHub login pages and a health check. No health data is
// served from here; it is only available through /mcp, behind OAuth. Any other path (including
// "/" with any query) is a 404.
const appHandler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // /mcp is handled by the OAuth wrapper before we get here. Never serve it from this path.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return json({ error: "not found" }, 404);
    }

    // GitHub login pages: /authorize and /callback.
    const authResponse = await handleAuthRoutes(request, env);
    if (authResponse) return authResponse;

    // Simple liveness check.
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true });
    }

    return json({ error: "not found" }, 404);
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
