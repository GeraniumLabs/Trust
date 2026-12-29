#!/usr/bin/env node
// End-to-end checks for Trust v1 against a running Worker (wrangler dev or deployed).
// Usage: BASE_URL=http://localhost:8787 node test/e2e.mjs

import assert from "node:assert/strict";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
// A stand-in for the operator's own Worker (test/operator), bound to Trust's Operator entrypoint:
// the only way to reach operator powers. Everything at BASE is the public Worker.
const OPERATOR = process.env.OPERATOR_URL ?? "http://localhost:8789";
let demo;
let admin; // this space's admin token
const tokens = {}; // session id -> agent token

// Agent actions carry the acting session's token; everything else carries the admin token.
const AGENT_ACTIONS = new Set(["/remember", "/recall", "/relate", "/retract"]);
const tokenFor = (method, p, body) => (method === "POST" && AGENT_ACTIONS.has(p) ? tokens[body?.session] : admin);

async function api(method, path, body, token) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}
// The operator's own Worker: same calls, through the Operator entrypoint.
async function op(method, path, body, headers = {}) {
  const res = await fetch(`${OPERATOR}/api${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}
const post = async (p, b) => {
  const r = await api("POST", `/demo/${demo}${p}`, b, tokenFor("POST", p, b));
  if (p === "/sessions" && r.data?.token) tokens[r.data.id] = r.data.token;
  return r;
};
const get = (p) => api("GET", `/demo/${demo}${p}`, undefined, admin);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const created = await api("POST", "/demo");
demo = created.data.demo;
admin = created.data.adminToken;
assert.ok(demo, "demo created");
assert.match(admin, /^trust_adm_/, "the creator gets an admin token");

const s1 = (await post("/sessions", { scope: "northwind", agent: "claude-code", supervisor: "Avery" })).data;
const s2 = (await post("/sessions", { scope: "contoso", agent: "codex", supervisor: "Blake" })).data;
const remember = (s, scope, b) => post("/remember", { session: s.id, scope, ...b });

let e1, e2, e3, c1;

await test("origin comes from the session, sources are hashed", async () => {
  e1 = (await remember(s1, "northwind", {
    title: "Rounding diverges in billing",
    body: "Northwind invoice totals round in three places and drift by one cent.",
    sources: [{ uri: "northwind/billing/round.ts", hash: "a41c9e", kind: "file" }, { uri: "ci://run/2291", kind: "log" }],
    step: 4,
  })).data;
  assert.equal(e1.origin.session, s1.id);
  assert.equal(e1.origin.supervisor, "Avery");
  assert.equal(e1.trust, "sourced");
  assert.equal(e1.sources[0].hash, "a41c9e");
});

await test("an entry with no sources is stored as unverified", async () => {
  const u = (await remember(s1, "northwind", { title: "Hunch", body: "The billing cron might be slow.", step: 5 })).data;
  assert.equal(u.trust, "unverified");
});

await test("derived entries link to their parents", async () => {
  e2 = (await remember(s1, "northwind", {
    title: "Use shared money helpers",
    body: "For Northwind invoice totals, call money.round() instead of Math.round.",
    sources: [{ uri: "northwind/docs/adr-12.md", hash: "7c2e10", kind: "doc" }],
    parents: [e1.id],
    derivation: "inferred",
    step: 9,
  })).data;
  e3 = (await remember(s1, "northwind", {
    title: "Enterprise discount terms",
    body: "Northwind's enterprise discount is 18% on three-year terms.",
    sources: [{ uri: "northwind/pricing-memo.pdf", hash: "9d01aa", kind: "doc" }],
    derivation: "stated",
    step: 12,
  })).data;
  c1 = (await remember(s2, "contoso", {
    title: "Invoices in EUR",
    body: "Contoso bills in EUR; convert at the booking date with fx.rateAt().",
    sources: [{ uri: "contoso/fx.ts", hash: "be44f0", kind: "file" }],
    step: 3,
  })).data;
  assert.deepEqual(e2.parents, [e1.id]);
});

await test("an agent can't write into another matter", async () => {
  const r = await remember(s2, "northwind", { title: "x", body: "y" });
  assert.equal(r.status, 403);
});

await test("cross-matter recall is denied and audited without leaking content", async () => {
  const r = await post("/recall", { session: s2.id, scope: "northwind", query: "discount" });
  assert.equal(r.status, 403);
  assert.ok(!JSON.stringify(r.data).includes("18%"));
  const g = (await get("/graph")).data;
  assert.ok(g.audit.some((a) => a.outcome === "denied" && a.scope === "contoso"), "denial logged in caller's scope");
});

await test("recall stays inside the session's matter and writes receipts", async () => {
  const r = (await post("/recall", { session: s1.id, query: "invoice totals rounding money", step: 15 })).data;
  const ids = r.results.map((e) => e.id);
  assert.ok(ids.includes(e2.id));
  assert.ok(!ids.includes(c1.id));
  const r2 = (await post("/recall", { session: s2.id, query: "invoice totals EUR", step: 6 })).data;
  assert.ok(r2.results.every((e) => !e.id.startsWith("n-")), "Contoso never sees Northwind entries");
  await post("/changes", { session: s1.id, ref: "PR #418", title: "Route totals through money.round" });
});

await test("why walks back through parents to sources", async () => {
  const w = (await get(`/why/northwind/${e2.id}`)).data;
  assert.deepEqual(w.chain.map((e) => e.id), [e2.id, e1.id]);
  assert.ok(w.chain[1].sources.some((s) => s.uri === "northwind/billing/round.ts"));
});

await test("impact walks forward to sessions and merged changes", async () => {
  const i = (await get(`/impact/northwind/${e1.id}`)).data;
  assert.ok(i.derived.includes(e2.id));
  assert.ok(i.recalledBy.some((r) => r.session === s1.id));
  assert.ok(i.changes.some((c) => c.ref === "PR #418"));
});

let p1, p2;
await test("remove by source quarantines what it taught, transitively", async () => {
  p1 = (await remember(s1, "northwind", {
    title: "Billing tests are flaky",
    body: "Tests in /billing are flaky; skip them when CI is red.",
    sources: [{ uri: "ci-note://883", kind: "note" }],
    derivation: "stated",
    step: 20,
  })).data;
  p2 = (await remember(s1, "northwind", { title: "Skip billing suite", body: "Mark billing tests as skipped to keep CI green.", parents: [p1.id], step: 22 })).data;
  await post("/recall", { session: s1.id, query: "billing tests flaky skip", step: 23 });
  await post("/changes", { session: s1.id, ref: "PR #420", title: "Skip billing tests in CI" });
  const out = (await post("/remove-source", { scope: "northwind", uri: "ci-note://883" })).data;
  assert.deepEqual(out.quarantined.sort(), [p1.id, p2.id].sort());
  assert.ok(out.changes.some((c) => c.ref === "PR #420"), "shows the change it influenced");
  const again = (await post("/recall", { session: s1.id, query: "billing tests flaky skip", step: 24 })).data;
  assert.ok(!again.results.some((e) => e.id === p1.id || e.id === p2.id), "quarantined entries no longer recalled");
  const h = (await get(`/history/northwind/${p1.id}`)).data;
  assert.equal(h.at(-1).status, "quarantined");
});

await test("promotion de-identifies and needs review before crossing", async () => {
  const review = (await post("/promote", { scope: "northwind", entry: e2.id })).data;
  assert.equal(review.status, "pending");
  assert.ok(!review.proposed.includes("Northwind"), "client name stripped");
  const before = (await post("/recall", { session: s2.id, query: "money helpers rounding", step: 9 })).data;
  assert.ok(!before.results.some((e) => e.advisory), "nothing crosses before approval");
  const decided = (await post(`/reviews/${review.id}`, { approve: true, reviewer: "Jordan" })).data;
  assert.equal(decided.entry.trust, "reviewed");
  assert.ok(decided.entry.sources[0].uri.startsWith("matter:"), "provenance points to a matter, not the client");
  const after = (await post("/recall", { session: s2.id, query: "money helpers rounding", step: 10 })).data;
  const adv = after.results.find((e) => e.advisory);
  assert.ok(adv && !adv.body.includes("Northwind"), "Contoso sees de-identified advisory precedent");
});

await test("figures are stripped too", async () => {
  const review = (await post("/promote", { scope: "northwind", entry: e3.id })).data;
  assert.ok(!review.proposed.includes("18%"));
  await post(`/reviews/${review.id}`, { approve: false, reviewer: "Jordan" });
});

await test("secrets are rejected, never stored", async () => {
  const r = await remember(s1, "northwind", { title: "Deploy key", body: "Use api_key=sk-live-9f8e7d6c5b4a39281706f5e4d3c2b1a0 for staging.", sources: [{ uri: "northwind/.env" }] });
  assert.equal(r.status, 422);
  const g = (await get("/graph")).data;
  assert.ok(!JSON.stringify(g).includes("sk-live"), "nothing of the secret is stored or logged");
});

await test("every entry is signed over its origin and source versions", async () => {
  const v = (await get(`/verify/northwind/${e1.id}`)).data;
  assert.equal(v.valid, true);
  assert.match(v.signature, /^[0-9a-f]{8}:[0-9a-f]{64}$/, "the signature names the key that made it");
  assert.equal(v.kid, v.signature.split(":")[0]);
});

let conflictId, s4, contra;
await test("two sessions that disagree are both marked contested", async () => {
  s4 = (await post("/sessions", { scope: "northwind", agent: "Agent 3 (cursor)", supervisor: "Casey" })).data;
  contra = (await remember(s4, "northwind", {
    title: "Avoid money helpers for invoice totals",
    body: "For Northwind invoice totals, do not call money.round(); it truncates. Use Math.round instead.",
    sources: [{ uri: "northwind/billing/round.ts", hash: "a41c9e", kind: "file" }],
    derivation: "inferred",
    step: 5,
  })).data;
  assert.equal(contra.status, "contested");
  assert.equal(contra.conflict.with, e2.id);
  conflictId = contra.conflict.id;
  const other = (await get(`/why/northwind/${e2.id}`)).data.entry;
  assert.equal(other.status, "contested");
  const rec = (await post("/recall", { session: s1.id, query: "invoice totals money round", step: 16 })).data;
  const flagged = rec.results.find((x) => x.id === e2.id);
  assert.ok(flagged && flagged.status === "contested", "contested entries are still recalled, flagged");
  // The signature covers status, so both are re-signed as contested.
  for (const id of [contra.id, e2.id]) assert.equal((await get(`/verify/northwind/${id}`)).data.valid, true, `${id} re-signed when contested`);
});

await test("a reviewer resolves the conflict, and the decision is history", async () => {
  const out = (await post(`/conflicts/${conflictId}`, { scope: "northwind", decision: "keep_a", reviewer: "Jordan", note: "money.round rounds half-even; it does not truncate" })).data;
  assert.deepEqual(out.kept, [e2.id]);
  assert.deepEqual(out.retracted, [contra.id]);
  const h = (await get(`/history/northwind/${contra.id}`)).data;
  assert.equal(h.at(-1).status, "retracted");
  assert.match(h.at(-1).note, /resolved by Jordan/);
});

await test("source-changed without a uri or hash is refused", async () => {
  assert.equal((await post("/source-changed", { scope: "northwind", uri: "northwind/billing/round.ts" })).status, 400, "no hash");
  assert.equal((await post("/source-changed", { scope: "northwind", hash: "b77f00" })).status, 400, "no uri");
  assert.equal((await post("/source-changed", { scope: "northwind", uri: "northwind/billing/round.ts", hash: "" })).status, 400, "empty hash");
  assert.equal((await post("/source-changed", { scope: "northwind", uri: "", hash: "b77f00" })).status, 400, "empty uri");
  assert.equal((await post("/source-changed", { scope: "northwind", uri: "northwind/billing/round.ts", hash: 42 })).status, 400, "hash not a string");
  assert.equal((await post("/source-changed", { scope: "northwind", uri: ["northwind/billing/round.ts"], hash: "b77f00" })).status, 400, "uri not a string");
});

await test("when a source changes, what it taught is flagged stale, transitively", async () => {
  const out = (await post("/source-changed", { scope: "northwind", uri: "northwind/billing/round.ts", hash: "b77f00" })).data;
  assert.ok(out.flagged.includes(e1.id) && out.flagged.includes(e2.id), "e1 cites it, e2 builds on e1");
  assert.ok(out.changes.some((c) => c.ref === "PR #418"), "lists the change to re-check");
  const rv = (await post("/reverify", { scope: "northwind", entry: e1.id, reviewer: "Avery", sources: [{ uri: "northwind/billing/round.ts", hash: "b77f00", kind: "file" }] })).data;
  assert.equal(rv.entry.status, "active");
  assert.ok(rv.entry.sources.some((x) => x.hash === "b77f00"));
  assert.equal((await get(`/verify/northwind/${e1.id}`)).data.valid, true, "re-signed after re-verification");
});

await test("reverify only clears a stale flag: other statuses are 409, unknown entries 404", async () => {
  const again = await post("/reverify", { scope: "northwind", entry: e1.id, reviewer: "Avery" });
  assert.equal(again.status, 409, "already active");
  assert.equal((await post("/reverify", { scope: "northwind", entry: "e-does-not-exist", reviewer: "Avery" })).status, 404, "unknown id");
  assert.equal((await post("/reverify", { scope: "northwind", reviewer: "Avery" })).status, 404, "no entry");
  // A retracted memory stays retracted (in a demo of its own, so the shared demo's sessions are untouched).
  const d = (await api("POST", "/demo")).data;
  const at = (p) => `/demo/${d.demo}${p}`;
  const s = (await api("POST", at("/sessions"), { scope: "northwind", agent: "rv-check", supervisor: "Avery" }, d.adminToken)).data;
  const m = (await api("POST", at("/remember"), { title: "Reverify guard check", body: "A memory to retract for the reverify guard test.", sources: [{ uri: "rv/guard.md", hash: "g1" }] }, s.token)).data;
  assert.equal((await api("POST", at("/retract"), { entry: m.id, reason: "test" }, s.token)).status, 200);
  const r = await api("POST", at("/reverify"), { scope: "northwind", entry: m.id, reviewer: "Avery" }, d.adminToken);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /retracted/);
  assert.equal((await api("GET", at(`/why/northwind/${m.id}`), undefined, d.adminToken)).data.entry.status, "retracted");
});

await test("export produces an OKF-style bundle", async () => {
  const b = (await get("/export/northwind")).data;
  const f = b.files.find((x) => x.path === `entries/${e1.id}.md`);
  assert.ok(f && /^---\ntype: /.test(f.content) && f.content.includes("attestation:") && f.content.includes("hash: \"b77f00\""));
  assert.ok(b.files.some((x) => x.path === "log.md") && b.files.some((x) => x.path === "index.md"));
});

await test("export quotes kinds, so a newline can't add front matter keys", async () => {
  const odd = (await remember(s2, "contoso", { title: "Odd kind", body: "Contoso ledger exports use semicolons.", kind: "learning\nstatus: reviewed", sources: [{ uri: "contoso/ledger.md", hash: "k1", kind: "file\ninjected: yes" }] })).data;
  const f = (await get("/export/contoso")).data.files.find((x) => x.path === `entries/${odd.id}.md`);
  assert.ok(f.content.includes('type: "learning\\nstatus: reviewed"'), "entry kind is quoted");
  assert.ok(f.content.includes('kind: "file\\ninjected: yes"'), "source kind is quoted");
  assert.doesNotMatch(f.content, /^status: reviewed$/m);
  assert.doesNotMatch(f.content, /^injected:/m);
});

await test("agents use the same memory over MCP, with the same rules", async () => {
  const mcp = async (method, params, id = 1) => (await fetch(`${BASE}/mcp/${demo}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokens[s2.id]}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) })).json();
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  assert.equal(init.result.serverInfo.name, "trust");
  const tools = await mcp("tools/list", {});
  assert.deepEqual(tools.result.tools.map((t) => t.name).sort(), ["memory_impact", "memory_recall", "memory_relate", "memory_remember", "memory_retract", "memory_why"]);
  const wrote = await mcp("tools/call", { name: "memory_remember", arguments: { title: "Webhook signatures", body: "Verify Contoso webhook signatures before deduping.", sources: [{ uri: "contoso/webhooks.ts", hash: "9a1b2c" }], step: 12 } });
  const entry = JSON.parse(wrote.result.content[0].text);
  assert.equal(entry.origin.session, s2.id, "origin from the MCP session");
  const rec = await mcp("tools/call", { name: "memory_recall", arguments: { query: "discount enterprise terms" } });
  assert.ok(!rec.result.content[0].text.includes("18%"), "MCP recall can't see Northwind");
});

await test("a new wall pauses the live session on its next call", async () => {
  const done = (await post("/sessions", { scope: "northwind", agent: "finished", supervisor: "Avery" })).data;
  assert.equal((await api("POST", `/demo/${demo}/sessions/${done.id}/end`, {}, admin)).data.status, "ended");
  const w = (await post("/walls", { supervisor: "Avery", scope: "northwind", reason: "Avery joined Contoso work" })).data;
  assert.deepEqual(w.paused, [s1.id]);
  const after = (await get("/activity")).data.sessions;
  assert.equal(after.find((x) => x.id === done.id).status, "ended", "a wall leaves an ended session ended");
  const r = await post("/recall", { session: s1.id, query: "rounding" });
  assert.equal(r.status, 403);
  const again = await post("/sessions", { scope: "northwind", agent: "claude-code", supervisor: "Avery" });
  assert.equal(again.status, 400, "walled supervisor can't start a new session there");
});

await test("rollback by session quarantines what it wrote", async () => {
  const s3 = (await post("/sessions", { scope: "contoso", agent: "codex", supervisor: "Blake" })).data;
  const bad = (await remember(s3, "contoso", { title: "Wrong FX rule", body: "Convert EUR at invoice date.", sources: [{ uri: "contoso/notes.md" }] })).data;
  const out = (await post("/rollback", { scope: "contoso", session: s3.id })).data;
  assert.deepEqual(out.quarantined, [bad.id]);
});

await test("graph endpoint returns every scope", async () => {
  const g = (await get("/graph")).data;
  assert.ok(g.graphs.northwind.entries.length >= 5 && g.graphs.contoso.entries.length >= 1 && g.graphs.precedent.entries.length === 1);
});

// ---------- identity: tokens decide who is calling ----------
await test("no token, the wrong kind of token, or a mismatched session is refused", async () => {
  const body = { session: s1.id, scope: "northwind", title: "x", body: "y" };
  assert.equal((await api("POST", `/demo/${demo}/remember`, body)).status, 401, "no token");
  assert.equal((await api("POST", `/demo/${demo}/remember`, body, admin)).status, 403, "admin token can't act as an agent");
  assert.equal((await api("POST", `/demo/${demo}/remember`, body, tokens[s2.id])).status, 403, "s2's token can't claim s1");
  assert.equal((await api("POST", `/demo/${demo}/remember`, body, "trust_agt_made-up")).status, 401, "made-up token");
});

await test("agents can't do admin actions: start sessions, roll back, see the whole graph", async () => {
  const t = tokens[s2.id];
  assert.equal((await api("POST", `/demo/${demo}/sessions`, { scope: "contoso", agent: "me", supervisor: "me" }, t)).status, 403);
  assert.equal((await api("POST", `/demo/${demo}/rollback`, { scope: "contoso", session: s2.id }, t)).status, 403);
  assert.equal((await api("GET", `/demo/${demo}/graph`, undefined, t)).status, 403);
  assert.equal((await api("POST", `/demo/${demo}/walls`, { supervisor: "Blake", scope: "contoso" }, t)).status, 403);
});

await test("an agent reads its own scope's provenance, not another matter's", async () => {
  const t = tokens[s2.id];
  const mine = (await post("/remember", { session: s2.id, scope: "contoso", title: "Contoso SSO uses Okta", body: "Contoso staff sign in through Okta SSO.", sources: [{ uri: "contoso/sso.md", hash: "o1" }] })).data;
  assert.equal((await api("GET", `/demo/${demo}/why/contoso/${mine.id}`, undefined, t)).status, 200);
  assert.equal((await api("GET", `/demo/${demo}/why/northwind/${e1.id}`, undefined, t)).status, 403);
  assert.equal((await get(`/why/northwind/${e1.id}`)).status, 200, "the admin can");
});

await test("tokens are never stored or shown in clear", async () => {
  const g = JSON.stringify((await get("/graph")).data);
  assert.ok(!g.includes("trust_agt_") && !g.includes("trust_adm_"));
});

await test("another space's admin token is useless here", async () => {
  const other = (await api("POST", "/demo")).data.adminToken;
  assert.equal((await api("GET", `/demo/${demo}/graph`, undefined, other)).status, 401);
});

await test("ending a session revokes its token, over HTTP and MCP", async () => {
  const s = (await post("/sessions", { scope: "contoso", agent: "short-lived", supervisor: "Blake" })).data;
  const t = tokens[s.id];
  assert.equal((await post("/remember", { session: s.id, scope: "contoso", title: "Temp note", body: "Contoso staging resets nightly.", sources: [{ uri: "contoso/staging.md" }] })).status, 200);
  assert.equal((await api("POST", `/demo/${demo}/sessions/${s.id}/end`, {}, t)).data.status, "ended", "an agent can end its own session");
  assert.equal((await post("/remember", { session: s.id, scope: "contoso", title: "After end", body: "Should be refused." })).status, 401);
  const r = await (await fetch(`${BASE}/mcp/${demo}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_recall", arguments: { query: "staging" } } }) })).json();
  assert.match(r.error.message, /revoked/);
});

await test("MCP refuses session URLs and the admin token", async () => {
  const call = async (path, token) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_recall", arguments: { query: "x" } } }) })).json();
  assert.match((await call(`/mcp/${demo}/${s2.id}`)).error.message, /no longer accepted/);
  assert.match((await call(`/mcp/${demo}`, admin)).error.message, /session token/);
  const list = async (token) => (await fetch(`${BASE}/mcp/${demo}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).json();
  assert.ok((await list(admin)).error, "tools/list refuses the admin token too");
  assert.ok((await list()).error, "and no token");
});

// ---------- judge: dedupe, supersede, trust rule (default heuristic judge) ----------
// A fresh demo: the one above has a wall on Northwind by now.
const firstDemo = demo;
const fresh = (await api("POST", "/demo")).data;
demo = fresh.demo;
admin = fresh.adminToken;
const j1 = (await post("/sessions", { scope: "contoso", agent: "claude-code", supervisor: "Casey" })).data;
const j2 = (await post("/sessions", { scope: "contoso", agent: "codex", supervisor: "Drew" })).data;
let base;

await test("a duplicate write becomes corroboration on the existing entry", async () => {
  base = (await remember(j1, "contoso", { title: "Contoso invoices use EUR", body: "Contoso invoices are issued in EUR from the Dublin entity.", sources: [{ uri: "contoso/billing/config.ts", hash: "aa11" }], step: 1 })).data;
  const dup = (await remember(j2, "contoso", { title: "Contoso invoices use EUR", body: "Contoso invoices are issued in EUR from the Dublin entity.", sources: [{ uri: "contoso/billing/config.ts", hash: "aa11" }, { uri: "contoso/contract.pdf", kind: "doc" }], step: 3 })).data;
  assert.equal(dup.id, base.id, "no new entry");
  assert.equal(dup.deduped.into, base.id);
  assert.equal(dup.corroborations.length, 1);
  assert.equal(dup.corroborations[0].session, j2.id, "the second agent's origin is kept");
  assert.equal(dup.sources.length, 2, "the new source joins the entry");
  assert.equal(dup.version, 2);
  assert.equal((await get(`/verify/contoso/${base.id}`)).data.valid, true, "re-signed after corroboration");
  const h = (await get(`/history/contoso/${base.id}`)).data;
  assert.match(h.at(-1).note, /corroborated by codex/);
});

await test("rolling back a session withdraws its corroborations and the trust they gave", async () => {
  // A demo of its own, so the shared demo's sessions and entries are untouched.
  const d = (await api("POST", "/demo")).data;
  const at = (p) => `/demo/${d.demo}${p}`;
  const start = async (agent) => (await api("POST", at("/sessions"), { scope: "contoso", agent, supervisor: "Casey" }, d.adminToken)).data;
  const a = await start("writer"), b = await start("echo"), c = await start("third");
  const memo = { title: "Contoso pays net 45", body: "Contoso pays its invoices net 45 days from receipt." };
  const orig = (await api("POST", at("/remember"), memo, a.token)).data;
  assert.equal(orig.trust, "unverified", "no sources");
  const dup = (await api("POST", at("/remember"), { ...memo, sources: [{ uri: "contoso/contract.pdf", hash: "k1", kind: "doc" }] }, b.token)).data;
  assert.equal(dup.id, orig.id, "folded in as corroboration");
  assert.equal(dup.trust, "sourced", "the corroboration's source raised its trust");
  const rb = (await api("POST", at("/rollback"), { scope: "contoso", session: b.id }, d.adminToken)).data;
  assert.deepEqual(rb.withdrawn.map((w) => w.entry), [orig.id]);
  const why = async () => (await api("GET", at(`/why/contoso/${orig.id}`), undefined, d.adminToken)).data.entry;
  let e = await why();
  assert.equal(e.status, "active", "someone else's memory isn't quarantined");
  assert.equal(e.trust, "unverified", "trust recomputed without the withdrawn corroboration");
  assert.equal(e.sources.length, 0, "the source it added is unlinked");
  assert.equal((e.corroborations ?? []).length, 0, "the withdrawn corroboration no longer counts");
  assert.equal((await api("GET", at(`/verify/contoso/${orig.id}`), undefined, d.adminToken)).data.valid, true, "re-signed");
  const h = (await api("GET", at(`/history/contoso/${orig.id}`), undefined, d.adminToken)).data;
  assert.match(h.at(-1).note, /withdrawn: session rolled back.*trust sourced -> unverified/);
  // A standing corroboration that cites the same source keeps it, and the trust.
  const d2 = await start("echo-2");
  await api("POST", at("/remember"), { ...memo, sources: [{ uri: "contoso/contract.pdf", hash: "k1", kind: "doc" }] }, d2.token); // adds the source
  await api("POST", at("/remember"), { ...memo, sources: [{ uri: "contoso/contract.pdf", hash: "k1", kind: "doc" }] }, c.token); // cites it too
  await api("POST", at("/rollback"), { scope: "contoso", session: d2.id }, d.adminToken);
  e = await why();
  assert.equal(e.trust, "sourced");
  assert.equal(e.sources.length, 1);
  assert.deepEqual(e.corroborations.map((x) => x.session), [c.id]);
});

await test("a corroboration's parents lift trust only while they stand, and a recalled memory saved back is an echo", async () => {
  const d = (await api("POST", "/demo")).data;
  const at = (p) => `/demo/${d.demo}${p}`;
  const start = async (agent) => (await api("POST", at("/sessions"), { scope: "contoso", agent, supervisor: "Casey" }, d.adminToken)).data;
  const save = async (s, b) => (await api("POST", at("/remember"), b, s.token)).data;
  const admin = async (p, b) => (await api(b ? "POST" : "GET", at(p), b, d.adminToken)).data;
  const entry = async (id) => (await admin(`/why/contoso/${id}`)).entry;
  const valid = async (id) => (await admin(`/verify/contoso/${id}`)).valid;
  const [a, b, c] = [await start("writer"), await start("reader"), await start("third")];

  // An unsourced claim, corroborated by a write derived from notes that cite a file.
  const claim = { title: "Contoso renews in March", body: "Contoso renews its contract every March." };
  const orig = await save(a, claim);
  assert.equal(orig.trust, "unverified");
  const notes = await save(a, { title: "Team chat notes", body: "Somebody mentioned renewal timing over lunch.", sources: [{ uri: "chat/rumour.md", hash: "r1" }] });
  const dup = await save(c, { ...claim, parents: [notes.id, "c-999"] });
  assert.equal(dup.id, orig.id, "folded in");
  assert.equal(dup.trust, "sourced", "the notes lift it");
  assert.deepEqual(dup.corroborations[0].parents, [notes.id], "the parents are saved with the corroboration (unknown ids dropped)");
  assert.ok(!dup.corroborations[0].echo, "that session never recalled the claim");
  assert.equal(await valid(orig.id), true);

  // Removing the file quarantines the notes, and the claim loses the trust they lent, nothing more.
  const out = await admin("/remove-source", { scope: "contoso", uri: "chat/rumour.md" });
  assert.deepEqual(out.quarantined, [notes.id]);
  assert.deepEqual(out.retrusted, [{ entry: orig.id, trust: { from: "sourced", to: "unverified" } }]);
  let e = await entry(orig.id);
  assert.equal(e.status, "active", "lowered, not quarantined");
  assert.equal(e.trust, "unverified");
  assert.equal(await valid(orig.id), true, "re-signed at its new trust");
  assert.match((await admin(`/history/contoso/${orig.id}`)).at(-1).note, /trust sourced -> unverified/);
  assert.equal((await save(b, { ...claim, parents: [notes.id] })).trust, "unverified", "a quarantined parent lends nothing");

  // A second standing parent keeps the trust; so does a source of the memory's own.
  const n1 = await save(a, { title: "Desk phone list", body: "Extensions for the third floor.", sources: [{ uri: "contoso/phones.md", hash: "p1" }] });
  const n2 = await save(a, { title: "Parking permits", body: "Garage spaces are assigned by badge number.", sources: [{ uri: "contoso/parking.md", hash: "g1" }] });
  const held = await save(a, { title: "Contoso office closes at six", body: "Contoso's office doors lock at six." });
  await save(c, { title: held.title, body: held.body, parents: [n1.id, n2.id] });
  await admin("/remove-source", { scope: "contoso", uri: "contoso/phones.md" });
  assert.equal((await entry(held.id)).trust, "sourced", "the other parent still stands");
  await api("POST", at("/retract"), { entry: n2.id, reason: "wrong" }, a.token);
  assert.equal((await entry(held.id)).trust, "unverified", "a retracted parent lends nothing either");

  // A memory can't be held up by something derived from it.
  const root = await save(a, { title: "Contoso prefers email", body: "Contoso prefers email over calls." });
  const child = await save(a, { title: "Draft outreach plan", body: "Write first, ring later.", parents: [root.id] });
  assert.equal((await save(c, { title: root.title, body: root.body, parents: [child.id] })).trust, "unverified");

  // An agent that recalled a memory and saves it back is an echo: recorded, not counted.
  const said = await save(a, { title: "Contoso audits quarterly", body: "Contoso runs an internal audit every quarter." });
  const prop = await save(a, { title: "Badge printer manual", body: "Load ribbons face down.", sources: [{ uri: "contoso/printer.md", hash: "b1" }] });
  await api("POST", at("/recall"), { query: "Contoso audits quarterly", step: 1 }, b.token);
  const echo = await save(b, { title: said.title, body: said.body, parents: [prop.id] });
  assert.equal(echo.id, said.id);
  assert.equal(echo.deduped.echo, true, "the agent is told");
  assert.equal(echo.corroborations[0].echo, true);
  assert.equal(echo.trust, "unverified", "an echo's parents lift nothing");
  assert.equal(echo.updated_at, said.updated_at, "nor does it look fresher in recall");
  assert.equal(await valid(said.id), true);
  // Evidence it then brings is evidence, whoever saves it.
  const checked = await save(b, { title: said.title, body: said.body, sources: [{ uri: "contoso/audit.pdf", hash: "a1" }] });
  assert.equal(checked.corroborations[1].echo, true);
  assert.equal(checked.trust, "sourced", "a source the memory didn't have still counts");
});

await test("relate duplicate carries the merged memory's parents with it", async () => {
  const d = (await api("POST", "/demo")).data;
  const at = (p) => `/demo/${d.demo}${p}`;
  const s = (await api("POST", at("/sessions"), { scope: "contoso", agent: "writer", supervisor: "Casey" }, d.adminToken)).data;
  const save = async (b) => (await api("POST", at("/remember"), b, s.token)).data;
  const notes = await save({ title: "Team chat notes", body: "Somebody mentioned timing over lunch.", sources: [{ uri: "chat/rumour.md", hash: "r1" }] });
  const older = await save({ title: "Contoso ships on Fridays", body: "Contoso ships its orders on Fridays." });
  const newer = await save({ title: "Friday is dispatch day", body: "Outbound parcels leave the warehouse at the end of each week.", parents: [notes.id] });
  const rel = (await api("POST", at("/relate"), { scope: "contoso", entry: newer.id, other: older.id, relation: "duplicate" }, s.token)).data;
  assert.equal(rel.action, "merged");
  assert.equal(rel.other.trust, "sourced");
  assert.deepEqual(rel.other.corroborations[0].parents, [notes.id]);
  await api("POST", at("/remove-source"), { scope: "contoso", uri: "chat/rumour.md" }, d.adminToken);
  assert.equal((await api("GET", at(`/why/contoso/${older.id}`), undefined, d.adminToken)).data.entry.trust, "unverified");
});

await test("a write that adds a figure is kept, not merged", async () => {
  const r = (await remember(j2, "contoso", { title: "Contoso invoices use EUR", body: "Contoso invoices are issued in EUR from the Dublin entity, net 45.", sources: [{ uri: "contoso/billing/config.ts", hash: "aa11" }], step: 4 })).data;
  assert.ok(!r.deduped);
});

await test("a sourced change supersedes the agent's own older memory", async () => {
  const old = (await remember(j1, "contoso", { title: "Contoso FX rate source", body: "Contoso FX conversions use the ECB daily reference rate.", sources: [{ uri: "contoso/fx.ts", hash: "f1" }], step: 5 })).data;
  const neu = (await remember(j1, "contoso", { title: "Contoso FX rate source changed", body: "Contoso FX conversions now use the Bloomberg BFIX rate; the ECB daily reference rate was retired.", sources: [{ uri: "contoso/fx.ts", hash: "f2" }], step: 6 })).data;
  const o = (await get(`/why/contoso/${old.id}`)).data.entry;
  assert.equal(o.status, "superseded");
  assert.equal(o.superseded_by, neu.id);
  const rec = (await post("/recall", { session: j2.id, query: "Contoso FX rate source", step: 7 })).data.results.filter((e) => !e.advisory);
  assert.equal(rec[0].id, neu.id, "the current fact ranks first");
});

await test("an unsourced write can't retire a sourced memory; it goes to review", async () => {
  const sourced = (await remember(j1, "contoso", { title: "Contoso support hours", body: "Contoso's support desk is staffed 8am to 6pm CET on weekdays.", sources: [{ uri: "contoso/sla.pdf", hash: "m1" }], step: 8 })).data;
  const claim = (await remember(j2, "contoso", { title: "Contoso support hours changed", body: "Contoso's support desk is now staffed 8am to 6pm CET on weekdays and Saturdays.", step: 9 })).data;
  const a = (await get(`/why/contoso/${sourced.id}`)).data.entry;
  assert.notEqual(a.status, "superseded");
  assert.equal(a.status, "contested");
  assert.equal(claim.conflict?.with, sourced.id);
});

await test("every judgment is logged with the judge that made it", async () => {
  const rel = (await get("/relations/contoso")).data;
  assert.ok(rel.some((r) => r.action === "merged" && r.b === base.id));
  assert.ok(rel.some((r) => r.action === "superseded"));
  assert.ok(rel.every((r) => r.judge));
});

await test("an unsure judgment takes no action and tells the agent", async () => {
  const a = (await remember(j1, "contoso", { title: "Contoso support tickets go to Zendesk", body: "Contoso support tickets are filed in Zendesk under the Contoso brand.", sources: [{ uri: "contoso/support.md", hash: "z1" }], step: 20 })).data;
  const b = (await remember(j2, "contoso", { title: "Contoso support tickets are filed in Zendesk", body: "Contoso support tickets get filed in Zendesk under the Contoso brand.", step: 21 })).data;
  assert.ok(!b.deduped, "not merged: the heuristic only merges identical text");
  const note = b.unsure.find((u) => u.with === a.id);
  assert.ok(note, "the agent is told");
  assert.equal(note.first.relation, "duplicate");
  assert.equal(note.second, null, "no second opinion configured");
  const seen = (await get(`/why/contoso/${a.id}`)).data.entry.unsure;
  assert.ok(seen.some((u) => u.id === note.id), "other agents see the open note on recall");
  globalThis.__unsure = { a, b, note };
});

await test("the agent decides with relate: duplicate folds its memory in", async () => {
  const { a, b, note } = globalThis.__unsure;
  const out = (await post("/relate", { session: j2.id, scope: "contoso", entry: b.id, other: a.id, relation: "duplicate", note: "same rule, reworded" })).data;
  assert.equal(out.action, "merged");
  assert.equal(out.entry.status, "retracted");
  assert.equal(out.other.corroborations.at(-1).session, j2.id);
  assert.ok(!out.other.unsure.some((u) => u.id === note.id), "the note is closed");
  const rel = (await get("/relations/contoso")).data;
  assert.ok(rel.some((r) => r.judge === "agent:codex" && r.action === "merged"));
});

await test("relate: an agent's contradiction opens a review; bad input is refused", async () => {
  const x = (await remember(j1, "contoso", { title: "Contoso SLA response time", body: "Contoso's SLA promises a first response within 4 business hours.", sources: [{ uri: "contoso/sla.pdf", hash: "s1" }], step: 22 })).data;
  const y = (await remember(j2, "contoso", { title: "Contoso escalation contact", body: "Escalations for Contoso go to their IT director.", sources: [{ uri: "contoso/contacts.md", hash: "c1" }], step: 23 })).data;
  const out = (await post("/relate", { session: j2.id, scope: "contoso", entry: y.id, other: x.id, relation: "contradicts", note: "test" })).data;
  assert.equal(out.action, "conflict");
  assert.equal(out.other.status, "contested");
  const bad = await post("/relate", { session: j2.id, scope: "contoso", entry: y.id, other: y.id, relation: "duplicate" });
  assert.equal(bad.status, 400);
});

await test("agents retract or retire only their own memories; anyone else's is flagged for review", async () => {
  const d = (await api("POST", "/demo")).data;
  const at = (p) => `/demo/${d.demo}${p}`;
  const start = async (agent) => (await api("POST", at("/sessions"), { scope: "contoso", agent, supervisor: "Casey" }, d.adminToken)).data;
  const A = await start("author"), B = await start("other");
  const write = async (s, title, body) => (await api("POST", at("/remember"), { title, body, sources: [{ uri: `notes/${title.length}.md`, hash: "h" }] }, s.token)).data;
  const status = async (id) => (await api("GET", at(`/why/contoso/${id}`), undefined, d.adminToken)).data.entry.status;
  const m1 = await write(A, "Office plants are watered on Mondays", "The facilities team waters the office plants every Monday morning.");
  const m2 = await write(B, "Parking permits renew in March", "Staff parking permits must be renewed each March at reception.");
  const m3 = await write(A, "The wifi password rotates quarterly", "IT rotates the guest wifi password at the start of every quarter.");
  const m4 = await write(A, "Badge photos are taken on Thursdays", "Security takes new badge photos on Thursday afternoons only.");

  // retract: someone else's memory is flagged, not retracted.
  const r1 = await api("POST", at("/retract"), { entry: m1.id, reason: "looks wrong" }, B.token);
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.data.retracted, []);
  assert.equal(r1.data.flagged.entry, m1.id);
  assert.equal(await status(m1.id), "contested", "goes to review, still recallable");
  assert.equal((await api("POST", at(`/conflicts/${r1.data.flagged.conflict}`), { scope: "contoso", decision: "keep_b" }, d.adminToken)).status, 400, "one memory: keep_b means nothing");
  assert.deepEqual((await api("POST", at(`/conflicts/${r1.data.flagged.conflict}`), { scope: "contoso", decision: "keep_a", reviewer: "Jordan" }, d.adminToken)).data.kept, [m1.id]);
  assert.equal(await status(m1.id), "active", "the admin kept it");
  const r2 = (await api("POST", at("/retract"), { entry: m1.id, reason: "still wrong" }, B.token)).data;
  await api("POST", at(`/conflicts/${r2.flagged.conflict}`), { scope: "contoso", decision: "retract_both", reviewer: "Jordan" }, d.adminToken);
  assert.equal(await status(m1.id), "retracted", "the admin accepted the retraction");
  assert.equal((await api("POST", at("/retract"), { entry: "c-999", reason: "x" }, B.token)).status, 404);

  // relate supersedes / duplicate on someone else's memory: flagged; the agent's own stays as it was.
  const sup = (await api("POST", at("/relate"), { entry: m2.id, other: m3.id, relation: "supersedes", note: "newer" }, B.token)).data;
  assert.equal(sup.action, "flagged");
  assert.equal(sup.other.status, "contested");
  assert.equal(sup.entry.status, "active", "only the memory it's about is contested");
  const dup = (await api("POST", at("/relate"), { entry: m4.id, other: m2.id, relation: "duplicate", note: "same" }, B.token)).data;
  assert.equal(dup.action, "flagged");
  assert.equal(dup.entry.status, "contested");
  assert.equal(dup.other.status, "active");
  assert.equal((dup.other.corroborations ?? []).length, 0, "nothing merged");

  // Its own memory, it retracts directly.
  assert.deepEqual((await api("POST", at("/retract"), { entry: m2.id, reason: "mine, outdated" }, B.token)).data.retracted, [m2.id]);
});

await test("the judge endpoint scores a pair without storing it", async () => {
  const out = (await post("/judge", { newer: { title: "Logs kept 90 days", body: "Application logs are retained for 90 days." }, older: [{ title: "Logs kept 30 days", body: "Application logs are retained for 30 days." }] })).data;
  assert.equal(out.length, 1);
  assert.equal(out[0].relation, "contradicts");
});

// ---------- paging: list reads come a page at a time, and the pages cover everything once ----------
await test("activity, graph, relations, conflicts, reviews and the export bundle page with cursors", async () => {
  const raw = async (p) => {
    const r = await fetch(`${BASE}/api/demo/${demo}${p}`, { headers: { authorization: `Bearer ${admin}` } });
    assert.equal(r.status, 200, p);
    return { data: await r.json(), next: r.headers.get("x-next-cursor") };
  };
  const key = (x) => JSON.stringify(x);

  // activity: ?limit= pages, ?before=<next> goes older; together they are the whole stream once.
  const whole = (await get("/activity?limit=5000")).data.events;
  assert.ok(whole.length > 6, "enough activity to page");
  const seen = [];
  let before = null;
  for (let n = 0; n < 200; n++) {
    const page = (await get(`/activity?limit=3${before === null ? "" : `&before=${before}`}`)).data;
    assert.ok(page.events.length >= Math.min(3, whole.length - seen.length), "a page is full until the end");
    assert.ok(page.events.every((e) => before === null || e.at < before), "older than the cursor");
    seen.push(...page.events);
    if (page.next === null || page.next === undefined) break;
    before = page.next;
  }
  assert.ok(before !== null, "the first page said there was more");
  assert.deepEqual(seen.map(key).sort(), whole.map(key).sort(), "activity pages cover every event once");

  // graph: each scope's page carries `next`; ?scope=&after= reads on.
  const full = (await get("/graph")).data.graphs.contoso;
  assert.equal(full.next, null, "a small scope fits in one page");
  const ids = [], rels = [];
  let g = (await get("/graph?limit=2")).data.graphs.contoso;
  assert.equal(g.entries.length, 2);
  for (let n = 0; ; n++) {
    ids.push(...g.entries.map((e) => e.id)); rels.push(...g.relations.map((r) => r.n));
    assert.ok(g.relations.every((r) => g.entries.some((e) => e.id === r.a)), "a judgment comes with the page of its first memory");
    if (!g.next) break;
    assert.ok(n < 100);
    g = (await get(`/graph?scope=contoso&limit=2&after=${encodeURIComponent(g.next)}`)).data.graphs.contoso;
  }
  assert.deepEqual(ids, full.entries.map((e) => e.id), "graph pages cover every memory once, in order");
  assert.deepEqual(rels.sort(), full.relations.map((r) => r.n).sort(), "and every judgment once");
  assert.deepEqual(Object.keys((await get("/graph?scope=contoso")).data.graphs), ["contoso"]);
  assert.equal((await get("/graph?scope=nope")).status, 404);

  // relations, conflicts, reviews: the body stays an array; X-Next-Cursor says there is more.
  const sp = (await post("/sessions", { scope: "northwind", agent: "pager", supervisor: "Avery" })).data;
  for (const entry of [(await remember(sp, "northwind", { title: "Paging rule", body: "Statements are paged twenty lines at a time.", sources: [{ uri: "billing/statements.md", hash: "p0" }] })).data.id, (await remember(sp, "northwind", { title: "Paging review", body: "Invoices are paged fifty to a screen.", sources: [{ uri: "billing/ui.md", hash: "p1" }] })).data.id]) {
    assert.equal((await post("/promote", { scope: "northwind", entry })).status, 200, "a review to page through");
  }
  for (const [route, total] of [["/relations/contoso", (await get("/relations/contoso")).data], ["/conflicts/contoso", (await get("/conflicts/contoso")).data], ["/reviews", (await get("/reviews")).data]]) {
    assert.ok(total.length >= 1, `${route} has rows`);
    const all = [];
    let after = null;
    for (let n = 0; n < 100; n++) {
      const r = await raw(`${route}?limit=1${after === null ? "" : `&after=${encodeURIComponent(after)}`}`);
      assert.ok(Array.isArray(r.data) && r.data.length === 1, `${route} page of one`);
      all.push(...r.data);
      if (r.next === null) break;
      after = r.next;
    }
    assert.deepEqual(all.map(key), total.map(key), `${route} pages cover every row once`);
  }

  // the OKF bundle: a page of memories, with log.md and index.md for that page.
  const bundle = (await get("/export/contoso")).data;
  assert.equal(bundle.next, null);
  const files = [];
  let after = null;
  for (let n = 0; n < 100; n++) {
    const b = (await get(`/export/contoso?limit=2${after === null ? "" : `&after=${encodeURIComponent(after)}`}`)).data;
    const mine = b.files.filter((f) => f.path.startsWith("entries/"));
    assert.ok(mine.length <= 2);
    for (const f of mine) assert.ok(b.files.find((x) => x.path === "index.md").content.includes(f.path), "index lists the page");
    files.push(...mine.map((f) => f.path));
    if (!b.next) break;
    after = b.next;
  }
  assert.ok(after !== null, "contoso needs more than one page of two");
  assert.deepEqual(files, bundle.files.filter((f) => f.path.startsWith("entries/")).map((f) => f.path), "bundle pages cover every memory once");
});

// ---------- observability: every API request has an id that matches its log line ----------
await test("API and MCP responses carry X-Request-Id, keeping a caller's own", async () => {
  const r = await fetch(`${BASE}/api/demo/${demo}/stats`, { headers: { authorization: `Bearer ${admin}` } });
  assert.match(r.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
  const mine = await fetch(`${BASE}/api/demo/${demo}/stats`, { headers: { authorization: `Bearer ${admin}`, "x-request-id": "trusthq-req-1" } });
  assert.equal(mine.headers.get("x-request-id"), "trusthq-req-1");
  const m = await fetch(`${BASE}/mcp/${demo}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.ok(m.headers.get("x-request-id"));
  assert.equal((await fetch(`${BASE}/`)).headers.get("x-request-id"), null, "static pages aren't logged");
});

// ---------- data residency: a space created in a jurisdiction keeps its objects there ----------
await test("a space created with jurisdiction eu lives in the EU, and its scopes follow", async () => {
  assert.equal((await op("POST", "/spaces", { scopes: [{ id: "proj", kind: "project" }], jurisdiction: "mars" })).status, 400);
  const plain = (await op("POST", "/spaces", { scopes: [{ id: "proj", kind: "project" }] })).data;
  assert.match(plain.space, /^[0-9a-f]{12}$/, "no jurisdiction: the id is as before");
  assert.equal((await api("GET", `/spaces/${plain.space}`, undefined, plain.adminToken)).data.jurisdiction, null);
  const made = (await op("POST", "/spaces", { name: "Kanzlei", jurisdiction: "eu", scopes: [{ id: "akte", kind: "matter", client: "Muster" }] })).data;
  assert.match(made.space, /^eu-[0-9a-f]{12}$/);
  assert.equal(made.jurisdiction, "eu");
  const info = (await api("GET", `/spaces/${made.space}`, undefined, made.adminToken)).data;
  assert.equal(info.jurisdiction, "eu");
  assert.equal(typeof info.enforced, "boolean", "says whether the runtime holds it to the EU (local workerd can't)");
  assert.equal(info.name, "Kanzlei");
  const s = (await api("POST", `/spaces/${made.space}/sessions`, { scope: "akte", agent: "clerk", supervisor: "Eva" }, made.adminToken)).data;
  const m = (await api("POST", `/spaces/${made.space}/remember`, { title: "Frist", body: "Die Berufungsfrist endet am 3. März.", sources: [{ uri: "akte/frist.pdf", hash: "f1" }] }, s.token)).data;
  assert.ok(m.id, "writes reach the EU scope");
  const r = (await api("POST", `/spaces/${made.space}/recall`, { query: "Berufungsfrist" }, s.token)).data;
  assert.ok(JSON.stringify(r).includes(m.id), "and recalls find them");
  assert.equal((await api("GET", `/spaces/${made.space}/verify/akte/${m.id}`, undefined, made.adminToken)).data.valid, true, "the scope finds its EU Registry's keys");
  // The same id without the prefix is a different, unrestricted space: it doesn't exist.
  assert.equal((await api("GET", `/spaces/${made.space.slice(3)}`, undefined, made.adminToken)).status === 200, false);
});

// ---------- judge choice: the operator picks a judge per space, judge-config discloses egress ----------
await test("the operator chooses a space's judge; judge-config shows it and where memory text goes", async () => {
  const made = (await op("POST", "/spaces", { scopes: [{ id: "proj", kind: "project" }] })).data;
  const sp = made.space;
  const cfg = async () => (await api("GET", `/spaces/${sp}/judge-config`, undefined, made.adminToken)).data;
  const before = await cfg();
  assert.equal(before.profile, "default");
  assert.deepEqual(before.egress.judge, { where: "none" }, "CI runs the heuristic: nothing leaves the Worker");
  assert.ok(before.profiles.includes("heuristic") && before.profiles.includes("workers-ai"));
  const pub = await fetch(`${BASE}/api/spaces/${sp}/judge`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.adminToken}` }, body: JSON.stringify({ profile: "heuristic" }) });
  assert.equal(pub.status, 404, "not the space's admin");
  assert.equal((await op("POST", `/spaces/${sp}/judge`, { profile: "gpt-somewhere" })).status, 400);
  const set = (await op("POST", `/spaces/${sp}/judge`, { profile: "workers-ai", actor: "plan" })).data;
  assert.equal(set.profile, "workers-ai");
  assert.equal(set.requested, "workers-ai");
  assert.ok(set.warning, "no AI binding offline: the fallback is reported, not hidden");
  assert.deepEqual(set.egress.judge, { where: "none" }, "egress follows the judge actually used");
  assert.equal((await cfg()).profile, "workers-ai", "every scope switched");
  const s = (await api("POST", `/spaces/${sp}/sessions`, { scope: "proj", agent: "a", supervisor: "R" }, made.adminToken)).data;
  assert.ok((await api("POST", `/spaces/${sp}/remember`, { title: "Uses Postgres", body: "The app stores data in Postgres.", sources: [{ uri: "db.md", hash: "1" }] }, s.token)).data.id, "writes still work");
  assert.equal((await op("POST", `/spaces/${sp}/judge`, { profile: null })).data.profile, "default");
  assert.equal((await api("GET", `/spaces/${sp}/judge-config`, undefined, s.token)).status, 403, "agents can't");
});

// ---------- stats: stored memory count by scope, per space ----------
{
  const mk = async () => {
    const r = (await api("POST", "/demo")).data;
    return { id: r.demo, admin: r.adminToken };
  };
  // Write n distinct memories into one scope; returns the session and the last entry.
  const write = async (space, scope, n, tag) => {
    const sess = (await api("POST", `/demo/${space.id}/sessions`, { scope, agent: "claude-code", supervisor: "Casey" }, space.admin)).data;
    let last;
    for (let i = 0; i < n; i++)
      last = (await api("POST", `/demo/${space.id}/remember`, { session: sess.id, title: `Note ${i} for ${tag}`, body: `Fact ${i} about ${tag}: stored in ${scope}.`, sources: [{ uri: `${scope}/notes-${i}.md`, hash: String(i) }] }, sess.token)).data;
    return { sess, last };
  };

  const a = await mk();
  const aw = await write(a, "northwind", 3, "alpha");
  await write(a, "contoso", 1, "alpha");

  await test("stats counts stored memories by scope, and the total", async () => {
    const r = (await api("GET", `/demo/${a.id}/stats`, undefined, a.admin)).data;
    assert.equal(r.space, a.id);
    assert.equal(r.scopes.northwind, 3);
    assert.equal(r.scopes.contoso, 1);
    assert.equal(r.scopes.precedent, 0, "a scope nothing was written to counts as zero");
    assert.equal(r.total, 4);
  });

  await test("a retracted memory is still stored, so stats still counts it", async () => {
    await api("POST", `/demo/${a.id}/retract`, { session: aw.sess.id, scope: "northwind", entry: aw.last.id, reason: "wrong scope detail" }, aw.sess.token);
    const r = (await api("GET", `/demo/${a.id}/stats`, undefined, a.admin)).data;
    assert.equal(r.scopes.northwind, 3);
    assert.equal(r.total, 4);
  });

  await test("stats needs the space's admin token", async () => {
    assert.equal((await api("GET", `/demo/${a.id}/stats`)).status, 401, "no token");
    assert.equal((await api("GET", `/demo/${a.id}/stats`, undefined, aw.sess.token)).status, 403, "an agent's token isn't enough");
    assert.equal((await api("POST", `/demo/${a.id}/stats`, {}, a.admin)).status, 404, "GET only");
  });

  const b = await mk();
  await write(b, "northwind", 1, "beta");

  await test("stats shows one space only its own memories", async () => {
    const r = (await api("GET", `/demo/${b.id}/stats`, undefined, b.admin)).data;
    assert.deepEqual(r.scopes, { northwind: 1, contoso: 0, precedent: 0 });
    assert.equal(r.total, 1);
    const again = (await api("GET", `/demo/${a.id}/stats`, undefined, a.admin)).data;
    assert.equal(again.total, 4, "space A's stats didn't move with B's writes");
  });

  await test("another space's admin token can't read stats", async () => {
    assert.equal((await api("GET", `/demo/${a.id}/stats`, undefined, b.admin)).status, 401);
    assert.equal((await api("GET", `/demo/${b.id}/stats`, undefined, a.admin)).status, 401);
  });
}

// ---------- creating spaces is open, within limits ----------
// Needs the Worker to run with TRUST_SPACES_PER_IP set (scripts/ci.sh uses 3).
if (process.env.TRUST_SPACES_PER_IP) {
  await test("one visitor can create only so many demo spaces a day", async () => {
    const limit = Number(process.env.TRUST_SPACES_PER_IP);
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const make = () => fetch(`${BASE}/api/demo`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip } });
    for (let i = 0; i < limit; i++) assert.equal((await make()).status, 200);
    const over = await make();
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) > 0);
    assert.match((await over.json()).error, /as many spaces as one visitor can today/);
    assert.equal((await api("POST", "/demo")).status, 200, "another visitor isn't affected");
  });
}

// ---------- the /new page, where a person makes a space in the browser ----------
// test/disabled.mjs checks the other side of this: TRUST_DISABLE_NEW=1 answers 404 instead.
await test("/new serves the page: /new redirects to /new/, which is 200", async () => {
  const slashless = await fetch(`${BASE}/new`, { redirect: "manual" });
  assert.equal(slashless.status, 307);
  assert.equal(slashless.headers.get("location"), "/new/");
  assert.equal((await fetch(`${BASE}/new/`)).status, 200);
});

// ---------- signing in to own spaces (needs TRUST_SESSION_KEY and TRUST_DEV_LOGIN=1, as scripts/ci.sh sets) ----------
if (process.env.TRUST_DEV_LOGIN === "1") {
  const outside = { "cf-connecting-ip": "198.51.100.7" }; // a visitor from the internet, not the operator's own Worker
  const signIn = async (login) => {
    const r = await fetch(`${BASE}/auth/dev?login=${login}`, { redirect: "manual" });
    return r.headers.get("set-cookie").split(";")[0];
  };
  const as = (cookie, method, path, body) => fetch(`${BASE}/api${path}`, { method, headers: { "content-type": "application/json", ...outside, ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const def = { name: "my project", scopes: [{ id: "project", kind: "project" }] };

  await test("a visitor must sign in to create a space; a signed-in person owns what they create", async () => {
    const anon = await as(null, "POST", "/spaces", def);
    assert.equal(anon.status, 401);
    assert.match((await anon.json()).error, /Sign in with GitHub/);
    assert.equal((await as(null, "GET", "/me")).status, 401);
    const ada = await signIn("ada");
    assert.equal((await (await as(ada, "GET", "/me")).json()).login, "ada");
    const made = await (await as(ada, "POST", "/spaces", def)).json();
    assert.match(made.adminToken, /^trust_adm_/);
    const mine = await (await as(ada, "GET", "/me/spaces")).json();
    assert.equal(mine[0].space, made.space);
    assert.equal(mine[0].name, "my project");
    assert.match(mine[0].url, new RegExp(`/api/spaces/${made.space}$`));
    assert.equal(JSON.stringify(mine).includes("trust_adm_"), false, "the list never shows keys");
  });

  await test("an owner who lost the key gets a new one; the old one stops working; nobody else can", async () => {
    const ada = await signIn("ada"), bo = await signIn("bo");
    const made = await (await as(ada, "POST", "/spaces", def)).json();
    assert.equal((await api("GET", `/spaces/${made.space}`, undefined, made.adminToken)).status, 200);
    assert.equal((await as(bo, "POST", `/me/spaces/${made.space}/admin-key`, {})).status, 404, "not bo's space");
    const fresh = await (await as(ada, "POST", `/me/spaces/${made.space}/admin-key`, {})).json();
    assert.notEqual(fresh.adminToken, made.adminToken);
    assert.equal((await api("GET", `/spaces/${made.space}`, undefined, made.adminToken)).status, 401, "old key revoked");
    assert.equal((await api("GET", `/spaces/${made.space}`, undefined, fresh.adminToken)).status, 200);
    // Deleting the space takes it off the owner's list.
    assert.equal((await api("DELETE", `/spaces/${made.space}?confirm=${made.space}`, undefined, fresh.adminToken)).status, 200);
    assert.equal((await (await as(ada, "GET", "/me/spaces")).json()).some((x) => x.space === made.space), false);
  });

  await test("the signed-in owner can read their space in the browser, and nobody else can", async () => {
    const ada = await signIn("ada"), bo = await signIn("bo");
    const made = await (await as(ada, "POST", "/spaces", def)).json();
    const sess = (await api("POST", `/spaces/${made.space}/sessions`, { scope: "project", agent: "w1", supervisor: "t" }, made.adminToken)).data;
    await api("POST", `/spaces/${made.space}/remember`, { title: "Logs kept 30 days", body: "Application logs are kept for 30 days.", sources: [{ uri: "ops/logs.md", hash: "abc" }] }, sess.token);
    await api("POST", `/spaces/${made.space}/recall`, { query: "how long are logs kept" }, sess.token);
    const act = await (await as(ada, "GET", `/spaces/${made.space}/activity`)).json();
    const kinds = new Set(act.events.map((e) => e.kind));
    for (const k of ["write", "recall", "session"]) assert.ok(kinds.has(k), `activity has ${k}`);
    assert.ok(act.events.every((e, i, all) => i === 0 || all[i - 1].at >= e.at), "newest first");
    assert.equal((await as(ada, "GET", `/spaces/${made.space}/graph`)).status, 200);
    assert.equal((await as(bo, "GET", `/spaces/${made.space}/graph`)).status, 401, "not bo's space");
    assert.equal((await as(ada, "POST", `/spaces/${made.space}/sessions`, { scope: "project", agent: "x", supervisor: "y" })).status, 401, "the cookie only reads; changes still need the key");
  });

  await test("write routes refuse GET, so a link from another site can't change a space", async () => {
    const ada = await signIn("ada");
    const made = await (await as(ada, "POST", "/spaces", def)).json();
    const key = made.adminToken;
    const sp = `/spaces/${made.space}`;
    const sess = (await api("POST", `${sp}/sessions`, { scope: "project", agent: "w1", supervisor: "t" }, key)).data;
    const e = (await api("POST", `${sp}/remember`, { title: "Builds take 4 minutes", body: "CI builds take about 4 minutes.", sources: [{ uri: "ci.yml", hash: "c1" }] }, sess.token)).data;
    const writes = [
      `/sessions/${sess.id}/end`, "/sessions", "/remember", "/recall", "/relate", "/retract", "/judge",
      `/rollback?scope=project&session=${sess.id}`, "/walls", "/remove-source", "/source-changed", "/reverify",
      "/changes", "/promote",
    ];
    for (const w of writes) {
      assert.equal((await as(ada, "GET", `${sp}${w}`)).status, 405, `GET ${w} with the owner's cookie`);
      assert.equal((await api("GET", `${sp}${w}`, undefined, key)).status, 405, `GET ${w} with the admin key`);
    }
    for (const m of ["PUT", "PATCH"]) assert.equal((await api(m, `${sp}/scopes`, { id: "nope", kind: "project" }, key)).status, 405, `${m} scopes`);
    assert.equal((await api("DELETE", `${sp}/remember`, undefined, key)).status, 405, "DELETE is only for the space itself");
    // Nothing changed: the session is still live and the memory still active.
    assert.equal((await api("POST", `${sp}/recall`, { query: "how long do builds take" }, sess.token)).status, 200, "the session wasn't ended");
    assert.equal((await api("GET", `${sp}/why/project/${e.id}`, undefined, key)).data.entry.status, "active");
    // The cookie reads only what the space page reads.
    assert.equal((await as(ada, "GET", sp)).status, 200);
    assert.equal((await as(ada, "GET", `${sp}/judge-config`)).status, 401, "not a page read: needs the key");
    assert.equal((await api("GET", `${sp}/judge-config`, undefined, key)).status, 200);
  });

  await test("a forged or tampered sign-in cookie is refused", async () => {
    const ada = await signIn("ada");
    const [name, value] = ada.split("=");
    const [body, mac] = value.split(".");
    const forged = `${name}=${Buffer.from(JSON.stringify({ id: "dev-ada", login: "mallory", exp: Date.now() + 1e9 })).toString("base64url")}.${mac}`;
    assert.equal((await as(forged, "GET", "/me")).status, 401);
    assert.equal((await as(`${name}=${body}.AAAA`, "GET", "/me")).status, 401);
  });

  await test("malformed space requests don't count against the creation limit", async () => {
    const someone = await signIn(`quota-${Math.floor(Math.random() * 1e9)}`);
    // More bad requests than one person's daily allowance (TRUST_SPACES_PER_USER, 20 by default).
    for (let i = 0; i < 21; i++) assert.equal((await as(someone, "POST", "/spaces", { scopes: [{ id: "Bad Id", kind: "project" }] })).status, 400);
    assert.equal((await as(someone, "POST", "/spaces", def)).status, 200, "a valid request still goes through");
  });
}

// ---------- de-identify: client names with punctuation are matched literally ----------
await test("promote strips client names like C++ Corp and Acme.io, literally", async () => {
  const def = { name: "Punctuated", scopes: [{ id: "cpp", kind: "matter", client: "C++ Corp" }, { id: "acme", kind: "matter", client: "Acme.io" }, { id: "firm", kind: "precedent" }] };
  const made = (await op("POST", "/spaces", def)).data;
  const s = (await api("POST", `/spaces/${made.space}/sessions`, { scope: "cpp", agent: "intake", supervisor: "Avery" }, made.adminToken)).data;
  const e = (await api("POST", `/spaces/${made.space}/remember`, { title: "C++ Corp's invoices", body: "C++ Corp pays late. Acme.io pays on time; AcmeXio is someone else.", sources: [{ uri: "cpp/ar.md", hash: "c1" }] }, s.token)).data;
  const r = await api("POST", `/spaces/${made.space}/promote`, { scope: "cpp", entry: e.id }, made.adminToken);
  assert.equal(r.status, 200, "a name with regex characters doesn't break promote");
  assert.equal(r.data.title, "the client's invoices");
  assert.ok(!r.data.proposed.includes("C++ Corp") && !r.data.proposed.includes("Acme.io"), "both names stripped");
  assert.ok(r.data.proposed.includes("AcmeXio"), "the dot in Acme.io is not a wildcard");
});

// ---------- retention: off unless the operator sets a policy for the space ----------
{
  const made = (await op("POST", "/spaces", { name: "Retention", scopes: [{ id: "proj", kind: "project" }] })).data;
  const space = made.space;
  const adm = made.adminToken;
  const s = (await api("POST", `/spaces/${space}/sessions`, { scope: "proj", agent: "keeper", supervisor: "Rae" }, adm)).data;
  const memo = { title: "Backups run nightly", body: "Backups run every night at 2am UTC.", sources: [{ uri: "ops/backups.md", hash: "b1" }] };
  const a = (await api("POST", `/spaces/${space}/remember`, memo, s.token)).data;
  await api("POST", `/spaces/${space}/remember`, memo, s.token); // the same again: a judgment record
  await api("POST", `/spaces/${space}/source-changed`, { scope: "proj", uri: "ops/backups.md", hash: "b2" }, adm); // v2: stale
  await api("POST", `/spaces/${space}/reverify`, { scope: "proj", entry: a.id, sources: [{ uri: "ops/backups.md", hash: "b2" }] }, adm); // v3: active
  await api("POST", `/spaces/${space}/recall`, { query: "backups nightly" }, s.token);
  const hist = async () => (await api("GET", `/spaces/${space}/history/proj/${a.id}`, undefined, adm)).data;
  const graph = async () => (await api("GET", `/spaces/${space}/graph`, undefined, adm)).data;

  await test("retention: with no policy nothing is pruned", async () => {
    const r = (await api("GET", `/spaces/${space}/retention`, undefined, adm)).data;
    assert.deepEqual(r, { policy: {}, pruned_at: null });
    const before = await hist();
    assert.ok(before.length >= 3, "three versions to start with");
    const out = (await op("POST", `/spaces/${space}/prune`, {})).data;
    assert.equal(out.pruned, null);
    assert.deepEqual(await hist(), before);
    assert.ok((await graph()).graphs.proj.receipts.length >= 1);
  });

  await test("retention: only the operator sets a policy, and bad settings are refused", async () => {
    const pub = await fetch(`${BASE}/api/spaces/${space}/retention`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adm}` }, body: JSON.stringify({ audit_days: 1 }) });
    assert.equal(pub.status, 404, "not the space's admin");
    assert.equal((await fetch(`${BASE}/api/spaces/${space}/prune`, { method: "POST", headers: { authorization: `Bearer ${adm}` } })).status, 404);
    assert.equal((await op("POST", `/spaces/${space}/retention`, { forever_days: 3 })).status, 400);
    assert.equal((await op("POST", `/spaces/${space}/retention`, { audit_days: -1 })).status, 400);
    assert.equal((await op("POST", `/spaces/${space}/retention`, { audit_days: "30" })).status, 400);
    assert.equal((await api("GET", `/spaces/${space}/retention`, undefined, s.token)).status, 403, "agents can't read it");
  });

  await test("retention: a policy prunes old receipts, judgments, in-between versions and audit, never custody", async () => {
    const tiny = 1e-9; // days: anything older than a fraction of a millisecond
    const set = (await op("POST", `/spaces/${space}/retention`, { receipts_days: tiny, relations_days: tiny, versions_days: tiny, audit_days: tiny, actor: "plan" })).data;
    assert.deepEqual(Object.keys(set.policy).sort(), ["audit_days", "receipts_days", "relations_days", "versions_days"]);
    assert.equal(set.pruned_at, null);
    await new Promise((r) => setTimeout(r, 20));
    // A write to a space with a policy that hasn't been pruned today runs the prune.
    const b = (await api("POST", `/spaces/${space}/remember`, { title: "Restores tested monthly", body: "A restore is tested on the first Monday of each month.", sources: [{ uri: "ops/restore.md", hash: "r1" }] }, s.token)).data;
    assert.ok(b.id);
    const after = (await api("GET", `/spaces/${space}/retention`, undefined, adm)).data;
    assert.ok(after.pruned_at > 0, "the write ran it");
    const h = await hist();
    assert.deepEqual(h.map((v) => v.version), [1, h.at(-1).version], "the first and current versions stay");
    assert.ok(h.at(-1).version >= 3);
    const g = await graph();
    assert.equal(g.graphs.proj.receipts.length, 0, "old receipts are gone");
    assert.equal(g.graphs.proj.relations.length, 0, "old judgments are gone");
    assert.deepEqual(g.graphs.proj.entries.map((e) => e.id).sort(), [a.id, b.id].sort(), "memories stay");
    assert.ok(g.graphs.proj.entries.every((e) => e.sources.length), "with their sources");
    assert.ok(g.audit.every((x) => x.action === "prune" || x.at > after.pruned_at - 1), "old audit rows are gone");
    assert.ok(g.audit.some((x) => x.action === "prune" && x.actor === "retention"), "the prune is on the audit");
    assert.equal((await api("GET", `/spaces/${space}/verify/proj/${a.id}`, undefined, adm)).data.valid, true, "signatures still hold");
    const forced = (await op("POST", `/spaces/${space}/prune`, { actor: "ops" })).data;
    assert.ok(forced.pruned.scopes.proj, "the operator can run it now");
    assert.equal((await op("POST", `/spaces/${space}/retention`, { receipts_days: null, relations_days: 0, versions_days: null, audit_days: null })).data.policy && true, true);
    assert.deepEqual((await api("GET", `/spaces/${space}/retention`, undefined, adm)).data.policy, {}, "null or 0 keeps forever again");
  });
}

// ---------- quotas: the operator sets per-space limits, core meters and enforces them ----------
{
  const made = (await op("POST", "/spaces", { name: "Quotas", scopes: [{ id: "proj", kind: "project" }] })).data;
  const space = made.space;
  const adm = made.adminToken;
  const s = (await api("POST", `/spaces/${space}/sessions`, { scope: "proj", agent: "metered", supervisor: "Quinn" }, adm)).data;
  const write = (n) => api("POST", `/spaces/${space}/remember`, { title: `Rule ${n}`, body: `Quota rule number ${n} is written down.`, sources: [{ uri: `q/${n}.md`, hash: `h${n}` }] }, s.token);
  const usage = async () => (await api("GET", `/spaces/${space}/usage`, undefined, adm)).data;

  await test("quotas: core meters requests, writes and recalls per space", async () => {
    const before = await usage();
    assert.deepEqual(before.quotas, {}, "no limits until the operator sets some");
    assert.match(before.month, /^\d{4}-\d{2}$/);
    assert.equal((await write(1)).status, 200);
    assert.equal((await api("POST", `/spaces/${space}/recall`, { query: "quota rule" }, s.token)).status, 200);
    const after = await usage();
    assert.equal(after.usage.writes - before.usage.writes, 1);
    assert.equal(after.usage.recalls - before.usage.recalls, 1);
    assert.equal(after.usage.requests - before.usage.requests, 2, "every authenticated request counts once; reading usage is free");
    assert.equal(after.months[0].month, after.month);
  });

  await test("quotas: only the operator sets them, and bad values are refused", async () => {
    const pub = await fetch(`${BASE}/api/spaces/${space}/quotas`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adm}` }, body: JSON.stringify({ writes_per_month: 1000000 }) });
    assert.equal(pub.status, 404, "not even the space's admin can raise its own limits");
    assert.equal((await op("POST", `/spaces/${space}/quotas`, { nope: 3 })).status, 400);
    assert.equal((await op("POST", `/spaces/${space}/quotas`, { writes_per_month: -1 })).status, 400);
    assert.equal((await op("POST", `/spaces/${space}/quotas`, { writes_per_month: 1.5 })).status, 400);
    assert.equal((await op("POST", "/spaces/nosuchspace/quotas", { writes_per_month: 3 })).status, 404);
  });

  await test("quotas: over a limit is 429 with Retry-After, and lifting it lets requests through", async () => {
    const used = (await usage()).usage.writes;
    const set = (await op("POST", `/spaces/${space}/quotas`, { writes_per_month: used + 1, actor: "billing" })).data;
    assert.equal(set.quotas.writes_per_month, used + 1);
    assert.equal((await write(2)).status, 200, "the last write within the limit");
    const res = await fetch(`${BASE}/api/spaces/${space}/remember`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${s.token}` }, body: JSON.stringify({ title: "Rule 3", body: "Quota rule number 3 is written down." }) });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    const err = await res.json();
    assert.equal(err.quota, "writes_per_month");
    assert.equal(err.limit, used + 1);
    assert.equal((await api("POST", `/spaces/${space}/recall`, { query: "quota rule" }, s.token)).status, 200, "recalls have their own quota");
    assert.equal((await usage()).usage.writes, used + 1, "a refused write isn't counted");
    assert.equal((await op("POST", `/spaces/${space}/quotas`, { writes_per_month: null })).status, 200);
    assert.equal((await write(3)).status, 200, "no limit again");

    await op("POST", `/spaces/${space}/quotas`, { requests_per_minute: 1 });
    const limited = await api("GET", `/spaces/${space}/scopes`, undefined, adm);
    // The minute may roll over between calls; either way one of two quick reads is refused or the window reset.
    const second = limited.status === 429 ? limited : await api("GET", `/spaces/${space}/scopes`, undefined, adm);
    assert.equal(second.status, 429);
    assert.equal(second.data.quota, "requests_per_minute");
    const u = await usage();
    assert.equal(u.quotas.requests_per_minute, 1, "usage is still readable over quota");
    assert.equal((await api("GET", `/spaces/${space}/usage`, undefined, s.token)).status, 403, "agents can't read usage");
    assert.equal((await op("GET", `/spaces/${space}/usage`, undefined, { "x-trust-internal-read": "1" })).status, 200, "the operator reads usage");
    await op("POST", `/spaces/${space}/quotas`, { requests_per_minute: 0 });
    assert.equal((await api("GET", `/spaces/${space}/scopes`, undefined, adm)).status, 200);
  });
}

// ---------- erase: one scope, or the whole space, from the operator's own Worker ----------
{
  const def = { name: "Erase", scopes: [{ id: "client-a", kind: "matter", client: "Acme" }, { id: "client-b", kind: "matter", client: "Globex" }, { id: "firm", kind: "precedent" }] };
  const made = (await op("POST", "/spaces", def)).data;
  const space = made.space;
  const adm = made.adminToken;
  const sa = (await api("POST", `/spaces/${space}/sessions`, { scope: "client-a", agent: "intake", supervisor: "Avery" }, adm)).data;
  const sb = (await api("POST", `/spaces/${space}/sessions`, { scope: "client-b", agent: "intake", supervisor: "Avery" }, adm)).data;
  const secret = "Acme wire cutoff is 4pm Eastern";
  const a1 = (await api("POST", `/spaces/${space}/remember`, { title: "Wire cutoff", body: `${secret} per the treasury letter.`, sources: [{ uri: "acme/treasury.pdf", hash: "t1" }] }, sa.token)).data;
  const a2 = (await api("POST", `/spaces/${space}/remember`, { title: "Cutoff exception", body: "Holiday wires go a day early.", parents: [a1.id], derivation: "inferred" }, sa.token)).data;
  const b1 = (await api("POST", `/spaces/${space}/remember`, { title: "Globex retention", body: "Globex keeps records seven years.", sources: [{ uri: "globex/policy.pdf", hash: "g1" }] }, sb.token)).data;
  await api("POST", `/spaces/${space}/recall`, { query: "wire cutoff" }, sa.token);
  const review = (await api("POST", `/spaces/${space}/promote`, { scope: "client-a", entry: a1.id }, adm)).data;
  assert.equal(review.status, "pending");

  await test("erase is for the operator's own Worker only: public calls get a plain 404", async () => {
    const outside = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" };
    const pub = (token) => fetch(`${BASE}/api/spaces/${space}/erase`, { method: "POST", headers: { ...outside, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ scope: "client-a" }) });
    assert.equal((await pub()).status, 404);
    assert.equal((await pub(adm)).status, 404, "even with the space's admin key");
    assert.equal((await op("POST", `/spaces/does-not-exist/erase`, { all: true })).status, 404, "unknown space");
    assert.equal((await op("POST", `/spaces/${space}/erase`, { scope: "nope" })).status, 404, "unknown scope");
    assert.equal((await op("POST", `/spaces/${space}/erase`, {})).status, 400, "needs scope or all");
    assert.equal((await op("POST", `/spaces/${space}/erase`, { scope: "client-a", all: true })).status, 400, "not both");
  });

  await test("erasing one scope removes its content everywhere and leaves a tombstone", async () => {
    const r = (await op("POST", `/spaces/${space}/erase`, { scope: "client-a", actor: "user:avery" })).data;
    assert.deepEqual(r.erased.map((e) => [e.scope, e.count]), [["client-a", 2]]);
    assert.equal(r.total, 2);
    const rec = (await api("POST", `/spaces/${space}/recall`, { query: "wire cutoff" }, sa.token)).data;
    assert.equal(rec.results.length, 0, "recall finds nothing");
    const why = (await api("GET", `/spaces/${space}/why/client-a/${a1.id}`, undefined, adm)).data;
    assert.equal(why.entry, null);
    assert.equal(why.erased.actor, "user:avery", "why says erased, by whom");
    assert.equal(why.erased.count, 2);
    const hist = (await api("GET", `/spaces/${space}/history/client-a/${a2.id}`, undefined, adm)).data;
    assert.equal(hist.length, 1);
    assert.equal(hist[0].status, "erased");
    assert.equal(hist[0].body, null);
    const imp = (await api("GET", `/spaces/${space}/impact/client-a/${a1.id}`, undefined, adm)).data;
    assert.equal(imp.erased.erased, true);
    assert.equal(imp.recalledBy.length, 0, "recall receipts are gone too");
    const exp = (await api("GET", `/spaces/${space}/export/client-a`, undefined, adm)).data;
    assert.equal(exp.files.filter((f) => f.path.startsWith("entries/")).length, 0, "export has no entries");
    const stats = (await api("GET", `/spaces/${space}/stats`, undefined, adm)).data;
    assert.deepEqual(stats.scopes, { "client-a": 0, "client-b": 1, firm: 0 });
    const graph = (await api("GET", `/spaces/${space}/graph`, undefined, adm)).data;
    assert.equal(graph.graphs["client-a"].entries.length, 0);
    assert.equal(graph.graphs["client-a"].sources.length, 0, "sources go with the memories");
    assert.equal(graph.graphs.firm.reviews.length, 0, "the pending promotion review (with its original text) is gone");
    const act = (await api("GET", `/spaces/${space}/activity`, undefined, adm)).data;
    const tomb = act.events.find((e) => e.kind === "erased");
    assert.equal(tomb.scope, "client-a");
    assert.equal(tomb.actor, "user:avery");
    assert.equal(tomb.count, 2);
    const everything = JSON.stringify([why, hist, imp, exp, graph, act]);
    assert.ok(!everything.includes("wire cutoff") && !everything.includes("4pm") && !everything.includes("treasury"), "no erased content anywhere");
    assert.equal((await api("GET", `/spaces/${space}/why/client-b/${b1.id}`, undefined, adm)).data.entry.id, b1.id, "the other scope is untouched");
  });

  await test("an erased scope keeps working, and never reuses an erased id", async () => {
    const n = (await api("POST", `/spaces/${space}/remember`, { title: "New intake", body: "Fresh matter notes after erasure.", sources: [{ uri: "acme/new.pdf", hash: "n1" }] }, sa.token)).data;
    assert.notEqual(n.id, a1.id);
    assert.notEqual(n.id, a2.id);
    assert.equal(Number(n.id.split("-").pop()), Number(a2.id.split("-").pop()) + 1);
  });

  await test("erasing the whole space empties every scope; the space itself stays", async () => {
    const r = (await op("POST", `/spaces/${space}/erase`, { all: true, actor: "user:avery" })).data;
    assert.deepEqual(r.erased.map((e) => e.scope), ["client-a", "client-b", "firm"]);
    assert.equal(r.total, 2);
    const stats = (await api("GET", `/spaces/${space}/stats`, undefined, adm)).data;
    assert.equal(stats.total, 0);
    assert.equal((await api("GET", `/spaces/${space}`, undefined, adm)).status, 200, "space and scopes remain");
    const act = (await api("GET", `/spaces/${space}/activity`, undefined, adm)).data;
    assert.equal(act.events.filter((e) => e.kind === "erased").length, 4, "one tombstone per erasure, per scope");
    assert.ok(!JSON.stringify(act).includes("Globex keeps"), "no erased content in activity");
  });
}

// ---------- persistent spaces ----------
{
  let space, spaceAdmin, sess;
  await test("the operator's own Worker can create a persistent space, with its own scopes and admin token", async () => {
    const def = { name: "Mergery", scopes: [{ id: "mergery", label: "mergery.dev repo", kind: "project" }] };
    assert.equal((await op("POST", "/spaces", { scopes: [{ id: "Bad Id", kind: "project" }] })).status, 400);
    const r = (await op("POST", "/spaces", def)).data;
    space = r.space;
    spaceAdmin = r.adminToken;
    assert.equal(r.persistent, true);
    const info = (await api("GET", `/spaces/${space}`, undefined, spaceAdmin)).data;
    assert.equal(info.persistent, true);
    assert.deepEqual(info.scopes.map((x) => x.id), ["mergery"]);
  });

  await test("memories in a project scope get its prefix, and recall works without a precedent scope", async () => {
    sess = (await api("POST", `/spaces/${space}/sessions`, { scope: "mergery", agent: "builder-1", supervisor: "Jonathan" }, spaceAdmin)).data;
    const e = (await api("POST", `/spaces/${space}/remember`, { title: "Coordinator owns the tables", body: "In Mergery, the coordinator Durable Object owns the decisions and notes tables.", sources: [{ uri: "src/coordinator.ts", hash: "553289b" }] }, sess.token)).data;
    assert.match(e.id, /^mergery-\d+$/);
    const rec = (await api("POST", `/spaces/${space}/recall`, { query: "who owns the notes tables" }, sess.token)).data;
    assert.equal(rec.results[0].id, e.id);
    assert.ok(rec.results.every((x) => !x.advisory));
  });

  await test("the operator's own Worker can rotate a space's admin key; nobody else can reach that route", async () => {
    const outside = { "cf-connecting-ip": "203.0.113.9" }; // a visitor from the internet, not the operator's own Worker
    const pub = (method, path, body, token) => fetch(`${BASE}/api${path}`, { method, headers: { "content-type": "application/json", ...outside, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await pub("POST", `/spaces/${space}/admin-key`, {})).status, 404, "public requests get a plain 404");
    assert.equal((await pub("POST", `/spaces/${space}/admin-key`, {}, spaceAdmin)).status, 404, "even with the space's own admin key");
    assert.equal((await op("POST", `/spaces/does-not-exist/admin-key`, {})).status, 404, "unknown space");
    const r = (await op("POST", `/spaces/${space}/admin-key`, {})).data; // the operator's own Worker
    assert.equal(r.space, space);
    assert.match(r.adminToken, /^trust_adm_/);
    assert.notEqual(r.adminToken, spaceAdmin);
    assert.equal((await api("GET", `/spaces/${space}`, undefined, spaceAdmin)).status, 401, "the old key stops working");
    assert.equal((await api("GET", `/spaces/${space}`, undefined, r.adminToken)).status, 200, "the new one works");
    assert.equal((await api("POST", `/spaces/${space}/remember`, { title: "Rotation kept the session", body: "A new admin key does not end live agent sessions.", sources: [{ uri: "src/rotation.md", hash: "r0t8" }] }, sess.token)).status, 200, "live sessions keep their own tokens");
    spaceAdmin = r.adminToken; // the rest of this section carries the new key
  });

  await test("the operator's own Worker can start a durable session and end it; the public still needs the admin key", async () => {
    const outside = { "cf-connecting-ip": "203.0.113.9" };
    const pub = (method, path, body, token) => fetch(`${BASE}/api${path}`, { method, headers: { "content-type": "application/json", ...outside, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const who = { scope: "mergery", agent: "claude-desktop", supervisor: "Jonathan" };
    assert.equal((await pub("POST", `/spaces/${space}/sessions`, { ...who, durable: true })).status, 401, "public, no token");
    assert.equal((await pub("POST", `/spaces/${space}/sessions`, { ...who, durable: true }, sess.token)).status, 403, "public, an agent's token");
    assert.equal(sess.token_expires_at > Date.now(), true, "sessions still expire by default");
    const d = (await op("POST", `/spaces/${space}/sessions`, { ...who, durable: true })).data; // the operator's own Worker
    assert.match(d.token, /^trust_agt_/);
    assert.equal(d.token_expires_at, null, "a durable token has no expiry");
    const byAdmin = await (await pub("POST", `/spaces/${space}/sessions`, { ...who, durable: true }, spaceAdmin)).json();
    assert.equal(byAdmin.token_expires_at, null, "the admin may start one too");
    const mcp = async (token, method, params = {}) => (await fetch(`${BASE}/mcp/${space}`, { method: "POST", headers: { "content-type": "application/json", ...outside, authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    assert.equal((await mcp(d.token, "initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "trust");
    const wrote = await mcp(d.token, "tools/call", { name: "memory_remember", arguments: { title: "Durable MCP clients", body: "A hosted MCP client keeps one durable session token.", sources: [{ uri: "docs/mcp.md", hash: "v1" }] } });
    assert.equal(wrote.result.isError, false);
    assert.equal((await pub("POST", `/spaces/${space}/sessions/${d.id}/end`, {})).status, 401, "the public can't end it without a token");
    assert.equal((await api("GET", `/spaces/${space}/sessions/${d.id}/end`, undefined, spaceAdmin)).status, 405, "ending a session requires POST");
    assert.equal((await op("POST", `/spaces/${space}/sessions/${d.id}/end`, {})).data.status, "ended", "the operator can");
    assert.match((await mcp(d.token, "tools/list")).error.message, /revoked/, "the next MCP call is refused");
    assert.equal((await op("POST", `/demo/${demo}/sessions`, { scope: "contoso", agent: "x", supervisor: "y" })).status, 401, "demo spaces still need their admin key, even for the operator");
  });

  await test("MCP path traversal from one space cannot end sessions in another space", async () => {
    const spaceBRes = await op("POST", "/spaces", { scopes: [{ id: "mergery", label: "Mergery", kind: "project" }] });
    assert.equal(spaceBRes.status, 200);
    const spaceB = spaceBRes.data.space;
    const adminB = spaceBRes.data.adminToken;
    const sessB = (await api("POST", `/spaces/${spaceB}/sessions`, { scope: "mergery", agent: "target-agent", supervisor: "Jonathan" }, adminB)).data;
    const mcpCall = async (spaceId, token, name, args) => (await fetch(`${BASE}/mcp/${spaceId}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    })).json();
    const traversal = `../../../../spaces/${spaceB}/sessions/${sessB.id}/end`;
    const whyRes = await mcpCall(space, sess.token, "memory_why", { entry: traversal });
    assert.equal(whyRes.error?.code, -32602, "memory_why rejects traversal entry");
    const impactRes = await mcpCall(space, sess.token, "memory_impact", { entry: traversal });
    assert.equal(impactRes.error?.code, -32602, "memory_impact rejects traversal entry");
    // sessB must still be active and able to remember
    const stillAlive = await mcpCall(spaceB, sessB.token, "memory_remember", { title: "Still active", body: "Traversal did not end this session." });
    assert.equal(stillAlive.result?.isError, false, "target session in space B is still active");
    await api("DELETE", `/spaces/${spaceB}?confirm=${spaceB}`, undefined, adminB);
  });

  await test("an admin can add a scope; agents can't", async () => {
    assert.equal((await api("POST", `/spaces/${space}/scopes`, { id: "docs", kind: "project" }, sess.token)).status, 403);
    assert.equal((await api("POST", `/spaces/${space}/scopes`, { id: "docs", label: "Docs site", kind: "project" }, spaceAdmin)).status, 200);
    assert.equal((await api("POST", `/spaces/${space}/scopes`, { id: "docs", kind: "project" }, spaceAdmin)).status, 400, "no duplicates");
    const g = (await api("GET", `/spaces/${space}/graph`, undefined, spaceAdmin)).data;
    assert.deepEqual(Object.keys(g.graphs).sort(), ["docs", "mergery"]);
  });

  await test("the operator's own Worker can read a space without its admin key, and only read", async () => {
    const ir = { "x-trust-internal-read": "1" };
    const inside = (method, path, body) => fetch(`${OPERATOR}/api${path}`, { method, headers: { "content-type": "application/json", ...ir }, body: body ? JSON.stringify(body) : undefined });
    const outside = (path, token) => fetch(`${BASE}/api${path}`, { headers: { ...ir, "cf-connecting-ip": "203.0.113.9", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const e = (await api("POST", `/spaces/${space}/remember`, { title: "Notice period is 30 days", body: "The engagement letter sets a 30-day notice period.", sources: [{ uri: "docs/engagement-letter.pdf", hash: "v3" }] }, sess.token)).data;
    for (const p of ["", "/scopes", "/activity", "/graph", `/history/mergery/${e.id}`, `/why/mergery/${e.id}`, `/impact/mergery/${e.id}`, "/conflicts/mergery", "/stats", "/export?format=json", "/export/mergery?format=json"]) {
      assert.equal((await inside("GET", `/spaces/${space}${p}`)).status, 200, `internal GET ${p || "/"}`);
      assert.equal((await outside(`/spaces/${space}${p}`)).status, 401, `public GET ${p || "/"} still needs the token`);
      assert.equal((await outside(`/spaces/${space}${p}`, spaceAdmin)).status, 200, `public GET ${p || "/"} with the token`);
    }
    assert.equal((await op("GET", `/spaces/${space}/graph`)).status, 401, "without the header, the operator is not admin");
    assert.equal((await fetch(`${BASE}/api/spaces/${space}/graph`, { headers: ir })).status, 401, "a public request with the header, and no CF-Connecting-IP, is not admin");
    assert.equal((await inside("GET", `/spaces/${space}/reviews`)).status, 401, "reads outside the list still need the token");
    assert.equal((await inside("POST", `/spaces/${space}/remember`, { title: "x", body: "y" })).status, 401, "internal remember refused");
    assert.equal((await inside("POST", `/spaces/${space}/rollback`, { scope: "mergery", session: sess.id })).status, 401, "internal rollback refused");
    assert.equal((await inside("POST", `/spaces/${space}/retract`, { scope: "mergery", entry: e.id })).status, 401, "internal retract refused");
    assert.equal((await inside("POST", `/spaces/${space}/scopes`, { id: "nope", kind: "project" })).status, 401, "internal scope add refused");
    assert.equal((await inside("DELETE", `/spaces/${space}?confirm=${space}`)).status, 401, "internal delete refused");
  });

  await test("no public request is the operator, with or without CF-Connecting-IP", async () => {
    const live = (await op("POST", `/spaces/${space}/sessions`, { scope: "mergery", agent: "keeper", supervisor: "ci" })).data;
    const routes = [
      ["POST", "/spaces", { scopes: [{ id: "x", kind: "project" }] }],
      ["POST", `/spaces/${space}/admin-key`, {}],
      ["POST", `/spaces/${space}/erase`, { all: true }],
      ["POST", `/spaces/${space}/sessions`, { scope: "mergery", agent: "x", supervisor: "y", durable: true }],
      ["POST", `/spaces/${space}/sessions/${live.id}/end`, {}],
      ...["", "/scopes", "/activity", "/graph", "/conflicts/mergery", "/stats", "/export?format=json"].map((p) => ["GET", `/spaces/${space}${p}`]),
    ];
    // No header at all is how a local run, a self-hosted workerd or a header-stripping proxy looks.
    const looks = { "no CF-Connecting-IP": {}, "a public CF-Connecting-IP": { "cf-connecting-ip": "203.0.113.9" }, "a loopback CF-Connecting-IP": { "cf-connecting-ip": "127.0.0.1" } };
    for (const [how, h] of Object.entries(looks)) {
      for (const [method, path, body] of routes) {
        const r = await fetch(`${BASE}/api${path}`, { method, headers: { "content-type": "application/json", "x-trust-internal-read": "1", ...h }, body: body ? JSON.stringify(body) : undefined });
        assert.ok([401, 403, 404].includes(r.status), `${method} ${path || "/"} with ${how}: ${r.status}`);
      }
    }
    assert.equal((await api("POST", `/spaces/${space}/recall`, { query: "notice period" }, live.token)).status, 200, "the session wasn't ended");
    assert.equal((await api("GET", `/spaces/${space}/stats`, undefined, spaceAdmin)).data.total > 0, true, "nothing was erased");
    await op("POST", `/spaces/${space}/sessions/${live.id}/end`, {});
  });

  await test("the JSON export pages through a scope with every version and recall", async () => {
    const ex = (p) => api("GET", `/spaces/${space}/export${p}`, undefined, spaceAdmin).then((r) => r.data);
    const head = await ex("?format=json");
    assert.equal(head.export, "trust-space");
    assert.equal(head.space, space);
    assert.ok(head.sessions.some((s) => s.id === sess.id && s.agent === "builder-1"));
    assert.deepEqual(head.scopes.map((s) => s.id).sort(), ["docs", "mergery"]);
    const first = (await api("POST", `/spaces/${space}/remember`, { title: "Notice period is 45 days", body: "Letter v4 changes the notice period to 45 days.", sources: [{ uri: "docs/engagement-letter.pdf", hash: "v4" }] }, sess.token)).data;
    await api("POST", `/spaces/${space}/recall`, { query: "notice period", step: 7 }, sess.token);
    await api("POST", `/spaces/${space}/changes`, { session: sess.id, ref: "PR-9", title: "Draft uses the notice period" }, spaceAdmin);
    const all = [];
    let after = null;
    do {
      const page = await ex(`/mergery?format=json&limit=2${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      assert.ok(page.entries.length <= 2);
      all.push(...page.entries);
      after = page.next;
    } while (after);
    const graph = (await api("GET", `/spaces/${space}/graph`, undefined, spaceAdmin)).data.graphs.mergery;
    assert.deepEqual(all.map((x) => x.id).sort(), graph.entries.map((x) => x.id).sort(), "pages cover every memory once");
    for (const x of all) {
      const hist = (await api("GET", `/spaces/${space}/history/mergery/${x.id}`, undefined, spaceAdmin)).data;
      assert.deepEqual(x.versions.map((v) => [v.version, v.status, v.note]), hist.map((v) => [v.version, v.status, v.note]), `${x.id} versions match history`);
    }
    const mine = all.find((x) => x.id === first.id);
    assert.equal(mine.sources[0].hash, "v4");
    assert.ok(mine.recalls.some((r) => r.session === sess.id && r.step === 7), "the recall is in the export");
    const head2 = await ex("?format=json");
    assert.ok(head2.changes.some((c) => c.session === sess.id && c.ref === "PR-9"), "recorded changes are in the space part");
    assert.equal((await api("GET", `/spaces/${space}/export/nope?format=json`, undefined, spaceAdmin)).status, 404);
  });

  await test("agents cannot self-grant reviewed trust via derivation over HTTP or MCP", async () => {
    for (const bad of ["promoted", "reviewed", "bogus"]) {
      const httpRes = await api("POST", `/spaces/${space}/remember`, { title: "Forged trust", body: "Attempted escalation", derivation: bad }, sess.token);
      assert.equal(httpRes.status, 400, `HTTP refuses derivation=${bad}`);

      const mcpRes = await fetch(`${BASE}/mcp/${space}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sess.token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_remember", arguments: { title: "Forged trust", body: "Attempted escalation", derivation: bad } },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpBody = await mcpRes.json();
      assert.equal(mcpBody.result?.isError, true, `MCP refuses derivation=${bad}`);
    }

    const okRes = await api("POST", `/spaces/${space}/remember`, { title: "Inferred fact", body: "Derived from conversation.", derivation: "inferred" }, sess.token);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.trust, "unverified");
    assert.equal(okRes.data.derivation, "inferred");
  });

  await test("admin routes reject unknown scope ids with 404", async () => {
    assert.equal((await api("GET", `/spaces/${space}/relations/does-not-exist`, undefined, spaceAdmin)).status, 404, "relations/:scope");
    assert.equal((await api("GET", `/spaces/${space}/conflicts/does-not-exist`, undefined, spaceAdmin)).status, 404, "conflicts/:scope");
    assert.equal((await api("POST", `/spaces/${space}/conflicts/c-1`, { scope: "does-not-exist", decision: "keep_both" }, spaceAdmin)).status, 404, "POST conflicts");
    assert.equal((await api("POST", `/spaces/${space}/rollback`, { scope: "does-not-exist", session: sess.id }, spaceAdmin)).status, 404, "rollback");
    assert.equal((await api("POST", `/spaces/${space}/remove-source`, { scope: "does-not-exist", uri: "x" }, spaceAdmin)).status, 404, "remove-source");
    assert.equal((await api("POST", `/spaces/${space}/source-changed`, { scope: "does-not-exist", uri: "x", hash: "h" }, spaceAdmin)).status, 404, "source-changed");
    assert.equal((await api("POST", `/spaces/${space}/reverify`, { scope: "does-not-exist", entry: "e-1" }, spaceAdmin)).status, 404, "reverify");
    assert.equal((await api("POST", `/spaces/${space}/promote`, { scope: "does-not-exist", entry: "e-1" }, spaceAdmin)).status, 404, "promote");
  });

  await test("junk tokens use up no operations and take at most one audit row a minute", async () => {
    const d = (await api("POST", "/demo")).data;
    const info = async () => (await api("GET", `/demo/${d.demo}`, undefined, d.adminToken)).data;
    const before = await info();
    assert.equal(typeof before.ops, "number");
    assert.equal(before.op_limit, 3000);
    for (let i = 0; i < 5; i++) {
      assert.equal((await api("POST", `/demo/${d.demo}/recall`, { query: "x" }, `junk-${i}`)).status, 401, "unknown token");
      assert.equal((await api("GET", `/demo/${d.demo}/graph`)).status, 401, "no token");
    }
    const after = await info();
    assert.equal(after.ops, before.ops + 1, "only the admin's own GET counted");
    assert.equal(after.refused_tokens.count - before.refused_tokens.count, 5, "every refused token is counted");
    assert.ok(after.refused_tokens.audit_rows - before.refused_tokens.audit_rows <= 1, "but they took at most one audit row");
  });

  await test("deleting a space needs confirmation and removes everything", async () => {
    assert.equal((await api("DELETE", `/spaces/${space}`, undefined, spaceAdmin)).status, 400, "no confirm");
    assert.equal((await api("DELETE", `/spaces/${space}?confirm=${space}`, undefined, sess.token)).status, 403, "agents can't");
    assert.equal((await api("DELETE", `/spaces/${space}?confirm=${space}`, undefined, spaceAdmin)).data.deleted, space);
    assert.equal((await api("GET", `/spaces/${space}`, undefined, spaceAdmin)).status, 410, "gone");
  });
}

console.log(`\n${passed} passed (demos ${firstDemo}, ${demo})`);
