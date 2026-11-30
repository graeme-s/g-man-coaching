// Entry point of the g-man-coaching Worker.

export interface Env {
  // Secrets, set with `wrangler secret put` (never stored in the repo).
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
}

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
  async fetch(request: Request, _env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Browser "preflight" check before cross-origin requests.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // Simple liveness check.
    if (url.pathname === "/health" && request.method === "GET") {
      return json(request, { ok: true });
    }

    return json(request, { error: "not found" }, 404);
  },
};
