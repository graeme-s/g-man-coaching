// Unit tests for smoke.mjs. A fake fetch stands in for the Worker: nothing here touches the network.
// Run with:  node --test .github/scripts/
import { test } from "node:test";
import assert from "node:assert/strict";
import { smoke } from "./smoke.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const GOOD = {
  "/health": () => json({ ok: true }),
  "/.well-known/oauth-authorization-server": () => json({ registration_endpoint: "https://w.example/register" }),
};
// Fake fetch that answers by path and counts calls. `routes` values may be functions or arrays (one per call).
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    let route = routes[path];
    if (Array.isArray(route)) route = route[Math.min(calls.filter((p) => p === path).length - 1, route.length - 1)];
    if (!route) return json({}, 404);
    return typeof route === "function" ? route() : route;
  };
  return { fn, calls };
}
const fast = { retries: 3, delayMs: 1 };

test("passes on the first try when both endpoints are healthy", async () => {
  const f = fakeFetch(GOOD);
  const r = await smoke("https://w.example/", f.fn, fast);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.deepEqual(f.calls, ["/health", "/.well-known/oauth-authorization-server"]);
});

test("retries and passes once the Worker starts answering", async () => {
  const f = fakeFetch({ ...GOOD, "/health": [() => json({}, 503), () => json({}, 503), () => json({ ok: true })] });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
});

test("fails after all retries when /health never says ok", async () => {
  const f = fakeFetch({ ...GOOD, "/health": () => json({ ok: false }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 3);
  assert.match(r.problems[0], /not \{ok:true\}/);
});

test("fails when registration_endpoint is missing", async () => {
  const f = fakeFetch({ ...GOOD, "/.well-known/oauth-authorization-server": () => json({ issuer: "x" }) });
  const r = await smoke("https://w.example", f.fn, fast);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /registration_endpoint/);
});

test("fails on a non-JSON answer", async () => {
  const f = fakeFetch({ ...GOOD, "/health": () => new Response("<html>oops</html>") });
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
