// Entry point of the g-man-coaching Worker.
import { GManMCP } from "./mcp";
import { getLatest, getSnapshot } from "./snapshot";

// The Durable Object class must be exported from the Worker entry point.
export { GManMCP };

export interface Env {
  // Secrets, set with `wrangler secret put` (never stored in the repo).
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  // Durable Object namespace for MCP sessions (see wrangler.toml).
  MCP_OBJECT: DurableObjectNamespace;
  // Safety switch: /mcp only exists when this is exactly "true". Off until auth (#9) is in place.
  MCP_ENABLED?: string;
}

// The MCP handler (Streamable HTTP) mounted at /mcp.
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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Browser "preflight" check before cross-origin requests.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // MCP endpoint for Claude. Serves personal health data, so it is a plain 404 unless switched on.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (env.MCP_ENABLED !== "true") return json(request, { error: "not found" }, 404);
      return mcpHandler.fetch(request, env, ctx);
    }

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
          // No activities gives an empty 200 body, matching the old val.
          const latest = await getLatest(env);
          if (latest === undefined) {
            return new Response("", { headers: { "Content-Type": "application/json", ...corsHeaders(request) } });
          }
          return json(request, latest);
        }
        return json(request, { error: "Use ?mode=snapshot or ?mode=latest" }, 400);
      } catch (err) {
        return json(request, { error: (err as Error).message }, 500);
      }
    }

    return json(request, { error: "not found" }, 404);
  },
};
