// Post-deploy smoke test for the Worker (issue #44).
// Checks that the live Worker answers the things everything else depends on:
//   GET /health                                  -> JSON { ok: true }
//   GET /.well-known/oauth-authorization-server  -> JSON with a registration_endpoint
//   POST /mcp with no token                      -> 401 with a WWW-Authenticate header (the sign-in gate is on)
//   GET /                                        -> 404 (nothing is served at the root)
// It retries because a fresh deploy can take a few seconds to start answering.
//
// Command line:  node .github/scripts/smoke.mjs https://your-worker.example.workers.dev
// Exit code 0 = healthy, 1 = failed (the deploy workflow then rolls back).
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One attempt at all the checks. Returns a list of problems (empty = healthy). Never throws.
async function checkOnce(baseUrl, fetchFn) {
  const base = baseUrl.replace(/\/+$/, "");
  const problems = [];

  async function getJson(path) {
    try {
      const res = await fetchFn(base + path, { method: "GET" });
      if (!res.ok) return { error: `${path} returned HTTP ${res.status}` };
      try {
        return { body: await res.json() };
      } catch {
        return { error: `${path} did not return JSON` };
      }
    } catch (err) {
      return { error: `${path} request failed: ${err?.message ?? err}` };
    }
  }

  const health = await getJson("/health");
  if (health.error) problems.push(health.error);
  else if (health.body?.ok !== true) problems.push("/health JSON is not {ok:true}");

  const oauth = await getJson("/.well-known/oauth-authorization-server");
  if (oauth.error) problems.push(oauth.error);
  else if (typeof oauth.body?.registration_endpoint !== "string" || !oauth.body.registration_endpoint) {
    problems.push("/.well-known/oauth-authorization-server has no registration_endpoint");
  }

  // The sign-in gate: /mcp must refuse a request that carries no token.
  try {
    const res = await fetchFn(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
      }),
    });
    if (res.status !== 401) {
      problems.push(
        res.status === 200
          ? "/mcp answered 200 without a token: the sign-in gate is OFF"
          : `/mcp answered HTTP ${res.status} without a token (expected 401): the sign-in gate may be off`,
      );
    } else if (!res.headers.get("www-authenticate")) {
      problems.push("/mcp returned 401 but no WWW-Authenticate header");
    }
  } catch (err) {
    problems.push(`/mcp request failed: ${err?.message ?? err}`);
  }

  // Nothing should be served at the root.
  try {
    const res = await fetchFn(base + "/", { method: "GET" });
    if (res.status !== 404) problems.push(`GET / returned HTTP ${res.status} (expected 404)`);
  } catch (err) {
    problems.push(`GET / request failed: ${err?.message ?? err}`);
  }
  return problems;
}

// Runs the checks up to `retries` times, `delayMs` apart. Returns { ok, attempts, problems }.
export async function smoke(baseUrl, fetchFn = fetch, { retries = 5, delayMs = 5000 } = {}) {
  let problems = [];
  for (let attempt = 1; attempt <= retries; attempt++) {
    problems = await checkOnce(baseUrl, fetchFn);
    if (problems.length === 0) return { ok: true, attempts: attempt, problems: [] };
    console.log(`Smoke attempt ${attempt}/${retries} failed: ${problems.join("; ")}`);
    if (attempt < retries) await sleep(delayMs);
  }
  return { ok: false, attempts: retries, problems };
}

// Only runs when started from the command line (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.argv[2];
  if (!url) {
    console.error("Usage: node .github/scripts/smoke.mjs <worker-url>");
    process.exit(2);
  }
  const result = await smoke(url);
  if (result.ok) {
    console.log(`Smoke test passed for ${url} (attempt ${result.attempts}).`);
  } else {
    console.error(`Smoke test FAILED for ${url}: ${result.problems.join("; ")}`);
    process.exit(1);
  }
}
