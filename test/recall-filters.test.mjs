#!/usr/bin/env node
// Unit tests for recall filter validation and matching.
// Run via: npm run test:unit

import assert from "node:assert/strict";
import { matchesRecallFilters, normalizeRecallFilters, parseTimestamp } from "../.build/recall-filters.mjs";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const makeEntry = (overrides = {}) => ({
  id: "m-1",
  kind: "learning",
  title: "Notice period",
  body: "The notice period is 45 days.",
  status: "active",
  trust: "sourced",
  derivation: "stated",
  origin: { agent: "claude-code", session: "s-1", supervisor: "Avery", step: 4 },
  version: 1,
  created_at: Date.parse("2026-11-15T12:00:00Z"),
  updated_at: Date.parse("2026-11-15T12:00:00Z"),
  sources: [{ id: "src-1", uri: "docs/engagement-letter.pdf", hash: "v4", kind: "doc" }],
  parents: [],
  ...overrides,
});

test("parseTimestamp handles numbers, numeric strings, ISO strings, and invalid values", () => {
  assert.equal(parseTimestamp(1700000000000), 1700000000000);
  assert.equal(parseTimestamp("1700000000000"), 1700000000000);
  assert.equal(parseTimestamp("2026-11-15T12:00:00Z"), Date.parse("2026-11-15T12:00:00Z"));
  assert.equal(parseTimestamp(""), null);
  assert.equal(parseTimestamp("not-a-date"), null);
  assert.equal(parseTimestamp(NaN), null);
});

test("normalizeRecallFilters returns null when no filters are provided", () => {
  assert.deepEqual(normalizeRecallFilters(undefined), { ok: true, filters: null });
  assert.deepEqual(normalizeRecallFilters({}), { ok: true, filters: null });
  assert.deepEqual(normalizeRecallFilters({ query: "notice", step: 1 }), { ok: true, filters: null });
});

test("normalizeRecallFilters validates invalid filter values", () => {
  assert.equal(normalizeRecallFilters({ source: "" }).ok, false);
  assert.equal(normalizeRecallFilters({ source: {} }).ok, false);
  assert.equal(normalizeRecallFilters({ agent: "  " }).ok, false);
  assert.equal(normalizeRecallFilters({ created_after: "bogus" }).ok, false);
  assert.equal(normalizeRecallFilters({ created_before: NaN }).ok, false);
  assert.equal(normalizeRecallFilters({ stale: "true" }).ok, false);
  assert.equal(normalizeRecallFilters({ metadata: ["a"] }).ok, false);
  assert.equal(normalizeRecallFilters({ metadata: { nested: { a: 1 } } }).ok, false);
});

test("matchesRecallFilters: source by uri and optional version/hash", () => {
  const e = makeEntry();
  const byUri = normalizeRecallFilters({ source: "docs/engagement-letter.pdf" }).filters;
  const byId = normalizeRecallFilters({ source: "src-1" }).filters;
  const byUriVer = normalizeRecallFilters({ source: { uri: "docs/engagement-letter.pdf", version: "v4" } }).filters;
  const byWrongVer = normalizeRecallFilters({ source: { uri: "docs/engagement-letter.pdf", version: "v3" } }).filters;
  const byWrongUri = normalizeRecallFilters({ source: "docs/other.pdf" }).filters;

  assert.equal(matchesRecallFilters(e, byUri), true);
  assert.equal(matchesRecallFilters(e, byId), true);
  assert.equal(matchesRecallFilters(e, byUriVer), true);
  assert.equal(matchesRecallFilters(e, byWrongVer), false);
  assert.equal(matchesRecallFilters(e, byWrongUri), false);
});

test("matchesRecallFilters: agent", () => {
  const e = makeEntry();
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ agent: "claude-code" }).filters), true);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ agent: "codex" }).filters), false);
});

test("matchesRecallFilters: created_after and created_before (inclusive)", () => {
  const t = Date.parse("2026-11-15T12:00:00Z");
  const e = makeEntry({ created_at: t });
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ created_after: t }).filters), true);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ created_before: t }).filters), true);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ created_after: "2026-11-15T12:00:01Z" }).filters), false);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ created_before: "2026-11-15T11:59:59Z" }).filters), false);
});

test("matchesRecallFilters: stale true/false", () => {
  const active = makeEntry({ status: "active" });
  const stale = makeEntry({ status: "stale" });
  const excludeStale = normalizeRecallFilters({ stale: false }).filters;
  const onlyStale = normalizeRecallFilters({ stale: true }).filters;

  assert.equal(matchesRecallFilters(active, excludeStale), true);
  assert.equal(matchesRecallFilters(stale, excludeStale), false);
  assert.equal(matchesRecallFilters(active, onlyStale), false);
  assert.equal(matchesRecallFilters(stale, onlyStale), true);
});

test("matchesRecallFilters: metadata equality", () => {
  const e = makeEntry({ kind: "decision", trust: "reviewed", derivation: "inferred" });
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ metadata: { kind: "decision", trust: "reviewed" } }).filters), true);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ metadata: { supervisor: "Avery", step: 4 } }).filters), true);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ metadata: { kind: "learning" } }).filters), false);
  assert.equal(matchesRecallFilters(e, normalizeRecallFilters({ metadata: { unknown_key: "x" } }).filters), false);
});

test("matchesRecallFilters: combined filters require all to match", () => {
  const e = makeEntry();
  const matchAll = normalizeRecallFilters({
    source: { uri: "docs/engagement-letter.pdf", version: "v4" },
    agent: "claude-code",
    created_after: "2026-11-15T00:00:00Z",
    created_before: "2026-11-16T00:00:00Z",
    stale: false,
    metadata: { kind: "learning", trust: "sourced" },
  }).filters;
  assert.equal(matchesRecallFilters(e, matchAll), true);

  const failOne = normalizeRecallFilters({
    source: { uri: "docs/engagement-letter.pdf", version: "v4" },
    agent: "claude-code",
    stale: true,
  }).filters;
  assert.equal(matchesRecallFilters(e, failOne), false);
});

console.log(`\n${passed} passed`);
