#!/usr/bin/env node
// Signing-key checks, run by scripts/ci.sh against Workers started with different keys:
//   PHASE=nokey  no TRUST_SIGNING_KEY: nothing is signed and verify says why (no built-in key).
//   PHASE=a      TRUST_SIGNING_KEY=A: memories are signed with A's key id.
//   PHASE=b      TRUST_SIGNING_KEY=B, TRUST_SIGNING_KEY_PREVIOUS=A (a rotation): A's signatures
//                still verify, new and changed memories are signed with B.
// Phases a and b share STATE_FILE, and the Worker's local storage, between runs.
// Usage: BASE_URL=http://localhost:8791 PHASE=nokey node test/signing.mjs

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://localhost:8791";
const PHASE = process.env.PHASE;
const STATE_FILE = process.env.STATE_FILE ?? "/tmp/trust-signing-state.json";

async function api(method, path, body, token) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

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
  });
} else if (PHASE === "a") {
  await test("with a key, memories are signed as <key id>:<hmac>", async () => {
    const d = await newDemo();
    const e = await write(d, "signed-with-a");
    const v = await verify(d, e.id);
    assert.equal(v.valid, true);
    assert.match(v.signature, /^[0-9a-f]{8}:[0-9a-f]{64}$/);
    writeFileSync(STATE_FILE, JSON.stringify({ ...d, entry: e.id, kid: v.kid }));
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
} else {
  throw new Error("Set PHASE to nokey, a or b");
}

console.log(`\n${passed} passed`);
