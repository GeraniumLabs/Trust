#!/usr/bin/env node
// Unit tests for the per-space request logs and metrics (src/observe.ts). Usage: npm run test:unit

import assert from "node:assert/strict";

const O = await import(new URL("../.build/observe.mjs", import.meta.url));
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

// Capture what a request logs and writes to the metrics dataset.
async function run(url, init, handle, env = {}) {
  const lines = [];
  const points = [];
  const [log, err] = [console.log, console.error];
  console.log = (l) => lines.push(JSON.parse(l));
  console.error = (l) => lines.push(JSON.parse(l));
  try {
    const res = await O.observed(new Request(url, init), { TRUST_METRICS: { writeDataPoint: (p) => points.push(p) }, ...env }, init?.via ?? "public", handle);
    return { res, lines, points };
  } catch (e) {
    return { thrown: e, lines, points };
  } finally {
    console.log = log;
    console.error = err;
  }
}

await test("each API request is one JSON line with its space, route shape, status and time", async () => {
  const token = "trust_agt_secret123";
  const { res, lines, points } = await run(
    "https://t.example/api/spaces/abc123/history/proj/e-7",
    { headers: { authorization: `Bearer ${token}` } },
    async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
  );
  assert.equal(lines.length, 1);
  const r = lines[0];
  assert.equal(r.type, "trust.request");
  assert.equal(r.space, "abc123");
  assert.equal(r.action, "history");
  assert.equal(r.route, "/api/spaces/:space/history/:arg/:arg", "ids other than the space are not logged");
  assert.equal(r.status, 200);
  assert.equal(r.level, "info");
  assert.equal(r.auth, "bearer");
  assert.ok(r.ms >= 0);
  assert.equal(res.headers.get("x-request-id"), r.id);
  assert.ok(!JSON.stringify([lines, points]).includes(token), "never the token");
  assert.deepEqual(points, [{ indexes: ["abc123"], blobs: [r.route, "GET", "200", "public", "history"], doubles: [r.ms, 200] }]);
});

await test("errors are logged at their level, and a throw is logged as 500 and rethrown", async () => {
  const warn = await run("https://t.example/api/demo/x1/graph", {}, async () => new Response("{}", { status: 401 }));
  assert.equal(warn.lines[0].level, "warn");
  assert.equal(warn.lines[0].auth, "none");
  const boom = await run("https://t.example/api/spaces/s9/remember", { method: "POST", via: "operator" }, async () => { throw new Error("storage gone"); });
  assert.equal(boom.thrown.message, "storage gone");
  assert.equal(boom.lines[0].status, 500);
  assert.equal(boom.lines[0].level, "error");
  assert.equal(boom.lines[0].error, "storage gone");
});

await test("a caller's plain request id is kept; anything else gets a fresh one", async () => {
  const kept = await run("https://t.example/api/spaces/s1/stats", { headers: { "x-request-id": "hq-42.a_b" } }, async () => new Response("{}"));
  assert.equal(kept.res.headers.get("x-request-id"), "hq-42.a_b");
  const odd = await run("https://t.example/api/spaces/s1/stats", { headers: { "x-request-id": "has space; and <more>" } }, async () => new Response("{}"));
  assert.notEqual(odd.res.headers.get("x-request-id"), "has space; and <more>");
  assert.match(odd.res.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
});

await test("static pages are not logged; TRUST_REQUEST_LOGS=0 keeps metrics but drops the lines", async () => {
  const page = await run("https://t.example/demo/", {}, async () => new Response("<html>"));
  assert.equal(page.lines.length, 0);
  assert.equal(page.points.length, 0);
  assert.equal(page.res.headers.get("x-request-id"), null);
  const quiet = await run("https://t.example/mcp/s2", { method: "POST" }, async () => new Response("{}"), { TRUST_REQUEST_LOGS: "0" });
  assert.equal(quiet.lines.length, 0);
  assert.equal(quiet.points[0].indexes[0], "s2");
  assert.equal(quiet.points[0].blobs[0], "/mcp/:space");
});

await test("account routes keep the space and drop nothing sensitive", async () => {
  assert.deepEqual(O.describe(new URL("https://t/api/me/spaces/abc/admin-key")), { route: "/api/me/spaces/:space/admin-key", space: "abc", action: "me" });
  assert.deepEqual(O.describe(new URL("https://t/api/spaces")), { route: "/api/spaces", space: null, action: "spaces" });
  assert.deepEqual(O.describe(new URL("https://t/api/spaces/xyz")), { route: "/api/spaces/:space", space: "xyz", action: "" });
});

await test("the handler gets the request tagged with the logged id, so self-calls can pass it on", async () => {
  let seen = null;
  const fresh = await run("https://t.example/mcp/s3", { method: "POST", body: "{}" }, async (r) => { seen = r.headers.get("x-request-id"); return new Response(await r.text()); });
  assert.equal(seen, fresh.lines[0].id);
  assert.equal(fresh.res.headers.get("x-request-id"), seen);
  const inner = await run("https://t.example/api/demo/s3/recall", { method: "POST", headers: { "x-request-id": seen } }, async (r) => { assert.equal(r.headers.get("x-request-id"), seen); return new Response("{}"); });
  assert.equal(inner.lines[0].id, seen, "an inner call that passes the id on logs under the same one");
  const bad = await run("https://t.example/api/spaces/s1/stats", { headers: { "x-request-id": "no good!" } }, async (r) => { seen = r.headers.get("x-request-id"); return new Response("{}"); });
  assert.equal(seen, bad.lines[0].id, "a malformed caller id is replaced before the handler sees it");
});

console.log(`${passed} passed`);
