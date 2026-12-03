// Unit tests for smoke.mjs. A fake fetch stands in for the Worker: nothing here touches the network.
// Run with:  node --test .github/scripts/smoke.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { smoke } from "./smoke.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const GOOD = {
  "GET /health": () => json({ ok: true }),
  "GET /.well-known/oauth-authorization-server": () => json({ registration_endpoint: "https://w.example/register" }),
  "POST /mcp": () => new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="OAuth"' } }),
  "GET /": () => json({ error: "not found" }, 404),
};
// Fake fetch that answers by "METHOD /path" and counts calls. `routes` values may be functions or arrays (one per call).
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const key = `${init.method ?? "GET"} ${new URL(url).pathname}`;
    calls.push(key);
    let route = routes[key];
    if (Array.isArray(route)) route = route[Math.min(calls.filter((p) => p === key).length - 1, route.length - 1)];
    if (!route) return json({}, 404);
    return typeof route === "function" ? route(init) : route;
  };
  return { fn, calls };
}
const fast = { retries: 3, delayMs: 1 };

test("passes on the first try when everything is healthy and the gate is on", async () => {
  const f = fakeFetch(GOOD);
  const r = await smoke("https://w.example/", f.fn, fast);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.deepEqual(f.calls, ["GET /health", "GET /.well-known/oauth-authorization-server", "POST /mcp", "GET /"]);
});

test("retries and passes once the Worker starts answering", async () => {
  const f = fakeFetch({ ...GOOD, "GET /health": [() => json({}, 503), () => json({}, 503), () => json({ ok: true })] });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
});

test("fails after all retries when /health never says ok", async () => {
  const f = fakeFetch({ ...GOOD, "GET /health": () => json({ ok: false }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 3);
  assert.match(r.problems[0], /not \{ok:true\}/);
});

test("fails when registration_endpoint is missing", async () => {
  const f = fakeFetch({ ...GOOD, "GET /.well-known/oauth-authorization-server": () => json({ issuer: "x" }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /registration_endpoint/);
});

test("fails on a non-JSON answer", async () => {
  const f = fakeFetch({ ...GOOD, "GET /health": () => new Response("<html>oops</html>") });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /did not return JSON/);
});

test("a network error counts as a failure, not a crash", async () => {
  const r = await smoke("https://w.example", async () => { throw new Error("connection refused"); }, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /connection refused/);
});

test("defaults to 5 attempts", async () => {
  const f = fakeFetch({});
  const r = await smoke("https://w.example", f.fn, { delayMs: 1 });
  assert.equal(r.attempts, 5);
});

test("sends /mcp a tokenless JSON-RPC initialize POST", async () => {
  let seen;
  const f = fakeFetch({ ...GOOD, "POST /mcp": (init) => { seen = init; return GOOD["POST /mcp"](); } });
  await smoke("https://w.example", f.fn, fast);
  assert.equal(seen.headers.Authorization, undefined);
  assert.equal(seen.headers["Content-Type"], "application/json");
  assert.equal(seen.headers.Accept, "application/json, text/event-stream");
  assert.equal(JSON.parse(seen.body).method, "initialize");
});

test("fails loudly when /mcp answers 200 without a token", async () => {
  const f = fakeFetch({ ...GOOD, "POST /mcp": () => json({ result: {} }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /\/mcp answered 200 without a token: the sign-in gate is OFF/);
});

test("fails when /mcp returns 401 without a WWW-Authenticate header", async () => {
  const f = fakeFetch({ ...GOOD, "POST /mcp": () => new Response(null, { status: 401 }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /no WWW-Authenticate/);
});

test("fails when /mcp answers some other status", async () => {
  const f = fakeFetch({ ...GOOD, "POST /mcp": () => json({}, 500) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /HTTP 500/);
});

test("fails when GET / returns 200", async () => {
  const f = fakeFetch({ ...GOOD, "GET /": () => json({ hello: 1 }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /GET \/ returned HTTP 200/);
});
