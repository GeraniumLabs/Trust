#!/usr/bin/env node
// Signing-key checks, run by scripts/ci.sh against Workers started with different keys:
//   PHASE=nokey  no TRUST_SIGNING_KEY: nothing is signed and verify says why (no built-in key).
//   PHASE=a      TRUST_SIGNING_KEY=A: memories are signed with A's key id.
//   PHASE=b      TRUST_SIGNING_KEY=B, TRUST_SIGNING_KEY_PREVIOUS=A (a rotation): A's signatures
//                still verify, new and changed memories are signed with B, and the operator's
//                re-sign moves the rest to B so A can be dropped.
//   PHASE=c      TRUST_SIGNING_KEY=C only (B was lost): verify says the key is unknown, and the
//                operator recovers by re-signing with acceptUnverified, recorded in history.
//   PHASE=d      TRUST_SIGNING_KEY=C and a master key, TRUST_KEK=K: each new space signs with its
//                own key; the space from before keyrings keeps verifying, gets a keyring on its
//                first write with C as its previous key, and re-signing moves it over unvouched.
//   PHASE=e      TRUST_SIGNING_KEY=C, no TRUST_KEK: a space with a keyring is never signed with the
//                server key, and verify says the master key is missing.
// Phases a, b and c share STATE_FILE, and the Worker's local storage, between runs. Each phase
// also runs the operator harness (test/operator) at OPERATOR_URL.
// Usage: BASE_URL=http://localhost:8791 PHASE=nokey node test/signing.mjs

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://localhost:8791";
const PHASE = process.env.PHASE;
const STATE_FILE = process.env.STATE_FILE ?? "/tmp/trust-signing-state.json";
const OPERATOR = process.env.OPERATOR_URL ?? "http://localhost:8789";

async function api(method, path, body, token) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

// The operator's own Worker, through Trust's Operator entrypoint.
async function op(method, path, body) {
  const res = await fetch(`${OPERATOR}/api${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}

// A persistent space, made by the operator, with one memory in it.
async function newSpace() {
  const { space, adminToken } = (await op("POST", "/spaces", { name: "signing", scopes: [{ id: "proj", label: "proj", kind: "project" }] })).data;
  const s = (await api("POST", `/spaces/${space}/sessions`, { scope: "proj", agent: "signer", supervisor: "Avery" }, adminToken)).data;
  const e = (await api("POST", `/spaces/${space}/remember`, { title: "kept", body: "A memory that outlives a key.", sources: [{ uri: "docs/kept.md", hash: "h1" }] }, s.token)).data;
  return { space, admin: adminToken, entry: e.id };
}
const verifyIn = async (p, entry = p.entry) => (await api("GET", `/spaces/${p.space}/verify/proj/${entry}`, undefined, p.admin)).data;
// One more memory in a persistent space, from a new session.
async function writeIn(p, title) {
  const s = (await api("POST", `/spaces/${p.space}/sessions`, { scope: "proj", agent: "signer", supervisor: "Avery" }, p.admin)).data;
  return (await api("POST", `/spaces/${p.space}/remember`, { title, body: `${title}: another fact with a source.`, sources: [{ uri: `docs/${title}.md`, hash: "h2" }] }, s.token)).data;
}
const resign = (p, extra = {}) => op("POST", `/spaces/${p.space}/resign`, { all: true, actor: "ops-test", ...extra });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

async function newDemo() {
  const { demo, adminToken } = (await api("POST", "/demo")).data;
  const s = (await api("POST", `/demo/${demo}/sessions`, { scope: "northwind", agent: "signer", supervisor: "Avery" }, adminToken)).data;
  return { demo, admin: adminToken, token: s.token, session: s.id };
}
const write = async (d, title) =>
  (await api("POST", `/demo/${d.demo}/remember`, { session: d.session, scope: "northwind", title, body: `${title}: a fact with a source.`, sources: [{ uri: `docs/${title}.md`, hash: "h1" }] }, d.token)).data;
const verify = async (d, id) => (await api("GET", `/demo/${d.demo}/verify/northwind/${id}`, undefined, d.admin)).data;

if (PHASE === "nokey") {
  await test("with no signing key, nothing is signed and verify says why", async () => {
    const d = await newDemo();
    const e = await write(d, "unsigned");
    assert.ok(e.id, "the write itself still works");
    assert.equal(e.signature, undefined, "not signed with any built-in key");
    const v = await verify(d, e.id);
    assert.equal(v.valid, false);
    assert.match(v.reason, /TRUST_SIGNING_KEY/);
    assert.equal(v.code, "no_key");
  });
  await test("re-signing needs a signing key", async () => {
    const p = await newSpace();
    assert.equal((await resign(p)).status, 409);
  });
} else if (PHASE === "a") {
  await test("with a key, memories are signed as <key id>:<hmac>", async () => {
    const d = await newDemo();
    const e = await write(d, "signed-with-a");
    const v = await verify(d, e.id);
    assert.equal(v.valid, true);
    assert.match(v.signature, /^[0-9a-f]{8}:[0-9a-f]{64}$/);
    const p = await newSpace();
    assert.equal((await verifyIn(p)).valid, true);
    writeFileSync(STATE_FILE, JSON.stringify({ ...d, entry: e.id, kid: v.kid, persistent: p }));
  });
} else if (PHASE === "b") {
  const d = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  await test("after a rotation, the previous key's signatures still verify", async () => {
    const v = await verify(d, d.entry);
    assert.equal(v.valid, true);
    assert.equal(v.kid, d.kid, "signed by the previous key");
  });
  await test("new and changed memories are signed with the new key", async () => {
    const e = await write(d, "signed-with-b");
    const v = await verify(d, e.id);
    assert.equal(v.valid, true);
    assert.notEqual(v.kid, d.kid);
    await api("POST", `/demo/${d.demo}/retract`, { session: d.session, scope: "northwind", entry: d.entry, reason: "rotation test" }, d.token);
    const old = await verify(d, d.entry);
    assert.equal(old.valid, true, "re-signed when its status changed");
    assert.equal(old.kid, v.kid);
  });
  await test("re-signing is for the operator's own Worker only", async () => {
    const p = d.persistent;
    const r = await api("POST", `/spaces/${p.space}/resign`, { all: true }, p.admin);
    assert.equal(r.status, 404, "a public call gets a plain 404, even with the admin key");
    assert.equal((await op("POST", `/spaces/${p.space}/resign`, {})).status, 400, "needs { scope } or { all: true }");
    assert.equal((await op("POST", `/spaces/${p.space}/resign`, { scope: "nope" })).status, 404);
  });
  await test("the operator's re-sign finishes a rotation: the previous key's memories move to the new key", async () => {
    const p = d.persistent;
    const before = await verifyIn(p);
    assert.equal(before.kid, d.kid, "still signed with A");
    const r = (await resign(p)).data;
    assert.deepEqual(r.scopes[0].resigned, [p.entry]);
    assert.deepEqual(r.scopes[0].vouched, []);
    const after = await verifyIn(p);
    assert.equal(after.valid, true);
    assert.notEqual(after.kid, d.kid, "now signed with B, so A can be dropped");
    const again = (await resign(p)).data;
    assert.equal(again.scopes[0].current, 1, "a second run has nothing to do");
    writeFileSync(STATE_FILE, JSON.stringify({ ...d, persistent: { ...p, kid: after.kid } }));
  });
} else if (PHASE === "c") {
  const p = JSON.parse(readFileSync(STATE_FILE, "utf8")).persistent;
  await test("after a key is lost, verify says the key is unknown, not that the memory changed", async () => {
    const v = await verifyIn(p);
    assert.equal(v.valid, false);
    assert.equal(v.code, "unknown_key");
    assert.equal(v.kid, p.kid);
    assert.match(v.reason, /re-sign/);
  });
  await test("re-signing without acceptUnverified leaves memories it can't check alone", async () => {
    const r = (await resign(p)).data;
    assert.equal(r.acceptUnverified, false);
    assert.deepEqual(r.scopes[0].skipped, [{ id: p.entry, code: "unknown_key" }]);
    assert.equal((await verifyIn(p)).valid, false);
  });
  await test("with acceptUnverified the operator recovers them, and each memory's history says who vouched", async () => {
    const r = (await resign(p, { acceptUnverified: true })).data;
    assert.deepEqual(r.scopes[0].vouched, [p.entry]);
    const v = await verifyIn(p);
    assert.equal(v.valid, true);
    assert.notEqual(v.kid, p.kid, "signed with the current key");
    const h = (await api("GET", `/spaces/${p.space}/history/proj/${p.entry}`, undefined, p.admin)).data;
    const last = h[h.length - 1];
    assert.equal(last.actor, "ops-test");
    assert.match(last.note, /re-signed.*unknown_key/);
    assert.equal(last.status, "active", "status unchanged");
    writeFileSync(STATE_FILE, JSON.stringify({ persistent: { ...p, kid: v.kid }, serverKid: v.kid }));
  });
} else if (PHASE === "d") {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  const p = state.persistent;
  await test("each new space signs with its own key, not the server key", async () => {
    const one = await newSpace();
    const two = await newSpace();
    const [v1, v2] = [await verifyIn(one), await verifyIn(two)];
    assert.equal(v1.valid, true);
    assert.equal(v2.valid, true);
    assert.notEqual(v1.kid, state.serverKid, "not the server key");
    assert.notEqual(v1.kid, v2.kid, "two spaces, two keys");
    const d = await newDemo();
    const dv = await verify(d, (await write(d, "demo-own-key")).id);
    assert.equal(dv.valid, true);
    assert.notEqual(dv.kid, state.serverKid, "demo spaces get their own key too");
    writeFileSync(STATE_FILE, JSON.stringify({ ...state, keyed: { ...one, kid: v1.kid } }));
  });
  await test("a space made before keyrings still verifies with the server key", async () => {
    const v = await verifyIn(p);
    assert.equal(v.valid, true);
    assert.equal(v.kid, state.serverKid);
  });
  await test("its first write gives it its own key, and the server key's signatures keep verifying", async () => {
    const e = await writeIn(p, "after-keyring");
    const v = await verifyIn(p, e.id);
    assert.equal(v.valid, true);
    assert.notEqual(v.kid, state.serverKid, "the new memory is signed with the space's own key");
    const old = await verifyIn(p);
    assert.equal(old.valid, true, "the server key is now the space's previous key");
    assert.equal(old.kid, state.serverKid);
    writeFileSync(STATE_FILE, JSON.stringify({ ...JSON.parse(readFileSync(STATE_FILE, "utf8")), spaceKid: v.kid }));
  });
  await test("re-signing moves the older memories onto the space's key without anyone vouching", async () => {
    const r = (await resign(p)).data;
    assert.deepEqual(r.scopes[0].resigned, [p.entry]);
    assert.deepEqual(r.scopes[0].vouched, []);
    const v = await verifyIn(p);
    assert.equal(v.valid, true);
    assert.equal(v.kid, JSON.parse(readFileSync(STATE_FILE, "utf8")).spaceKid);
  });
} else if (PHASE === "e") {
  const { keyed, serverKid } = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  await test("without the master key, a space with its own keys isn't signed with the server key", async () => {
    const v = await verifyIn(keyed);
    assert.equal(v.valid, false);
    assert.equal(v.code, "no_key");
    assert.match(v.reason, /TRUST_KEK/);
    const e = await writeIn(keyed, "no-master-key");
    assert.ok(e.id, "the write itself still works");
    assert.equal((await verifyIn(keyed, e.id)).signature, null, "not signed with the server key");
  });
  await test("spaces without a keyring keep using the server key", async () => {
    const d = await newDemo();
    const v = await verify(d, (await write(d, "server-key")).id);
    assert.equal(v.valid, true);
    assert.equal(v.kid, serverKid);
  });
} else {
  throw new Error("Set PHASE to nokey, a, b, c, d or e");
}

console.log(`\n${passed} passed`);
