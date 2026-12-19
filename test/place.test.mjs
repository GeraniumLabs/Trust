#!/usr/bin/env node
// Unit tests for where a space's objects live (src/place.ts). Usage: npm run test:unit
// workerd can't run jurisdictions locally, so these check the routing against a fake namespace.

import assert from "node:assert/strict";

const P = await import(new URL("../.build/place.mjs", import.meta.url));
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

// A namespace that remembers which jurisdiction each id was made in.
function fakeNamespace(j = undefined) {
  return {
    j,
    jurisdiction(to) { return fakeNamespace(to); },
    idFromName(name) { return { name, jurisdiction: j }; },
    get(id) { return { id }; },
  };
}

await test("a space id names its jurisdiction; old ids and demos name none", async () => {
  assert.equal(P.jurisdictionOf("eu-3f9a0c1d2e4b"), "eu");
  assert.equal(P.jurisdictionOf("fedramp-0123456789ab"), "fedramp");
  assert.equal(P.jurisdictionOf("3f9a0c1d2e4b"), undefined);
  assert.equal(P.jurisdictionOf("a1b2c3d4"), undefined, "demo ids");
  assert.equal(P.jurisdictionOf("mars-3f9a0c1d2e4b"), undefined);
  assert.equal(P.jurisdictionOf("-eu"), undefined);
  assert.match(P.newSpaceId("eu"), /^eu-[0-9a-f]{12}$/);
  assert.match(P.newSpaceId(), /^[0-9a-f]{12}$/);
});

await test("an EU space's Registry and every scope are made in the EU namespace", async () => {
  const env = { REGISTRY: fakeNamespace(), SCOPE: fakeNamespace() };
  assert.deepEqual(P.registryStub(env, "eu-abc123abc123").id, { name: "eu-abc123abc123", jurisdiction: "eu" });
  assert.deepEqual(P.scopeStub(env, "eu-abc123abc123", "akte").id, { name: "eu-abc123abc123:akte", jurisdiction: "eu" });
  assert.deepEqual(P.registryStub(env, "abc123abc123").id, { name: "abc123abc123", jurisdiction: undefined }, "unrestricted as before");
  assert.deepEqual(P.scopeStub(env, "abc123abc123", "proj").id, { name: "abc123abc123:proj", jurisdiction: undefined });
});

await test("TRUST_DEV_NO_JURISDICTION=1 (local dev only) keeps the names but skips the jurisdiction", async () => {
  const env = { REGISTRY: fakeNamespace(), SCOPE: fakeNamespace(), TRUST_DEV_NO_JURISDICTION: "1" };
  assert.deepEqual(P.scopeStub(env, "eu-abc123abc123", "akte").id, { name: "eu-abc123abc123:akte", jurisdiction: undefined });
});

console.log(`${passed} passed`);
