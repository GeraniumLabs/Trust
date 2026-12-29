#!/usr/bin/env node
// Unit tests for the versioned schema migrations (src/schema.ts), on an in-memory SQLite database
// shaped like a Durable Object's storage. Usage: npm run test:unit

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

const S = await import(new URL("../.build/schema.mjs", import.meta.url));
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

// A stand-in for ctx.storage: sql.exec(query, ...bindings).toArray() and transactionSync(fn).
function storage() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    sql: {
      exec(q, ...args) {
        const st = db.prepare(q);
        const rows = /^\s*(SELECT|PRAGMA|WITH)/i.test(q) ? st.all(...args) : (st.run(...args), []);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
const version = (st) => Number(st.db.prepare(`SELECT v FROM meta WHERE k = 'schema_version'`).get()?.v ?? 0);
const tables = (st) => st.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name);
const columns = (st, t) => st.db.prepare(`SELECT name FROM pragma_table_info(?)`).all(t).map((r) => r.name);

await test("a new Registry and a new Scope get every table and the latest version", async () => {
  const reg = storage();
  assert.equal(S.migrate(reg, S.REGISTRY_MIGRATIONS), S.REGISTRY_MIGRATIONS.length);
  for (const t of ["meta", "scopes", "sessions", "walls", "changes", "tokens", "audit", "signing_keys", "usage", "quotas", "retention"]) assert.ok(tables(reg).includes(t), t);
  assert.ok(columns(reg, "scopes").includes("prefix"));
  const scope = storage();
  assert.equal(S.migrate(scope, S.SCOPE_MIGRATIONS), S.SCOPE_MIGRATIONS.length);
  for (const t of ["entries", "entry_versions", "sources", "receipts", "relations", "tombstones"]) assert.ok(tables(scope).includes(t), t);
  assert.equal(version(scope), S.SCOPE_MIGRATIONS.length);
  for (const c of ["trust", "added_sources", "withdrawn_at", "withdrawn_by", "parents", "echo"]) assert.ok(columns(scope, "corroborations").includes(c), c);
});

await test("a Scope at version 1 gets the corroboration columns, its rows kept", async () => {
  const st = storage();
  S.migrate(st, S.SCOPE_MIGRATIONS.slice(0, 1));
  st.db.exec(`INSERT INTO corroborations (entry, agent, session, sources, at) VALUES ('m-1', 'a', 's-1', '[]', 1)`);
  S.migrate(st, S.SCOPE_MIGRATIONS);
  assert.equal(version(st), S.SCOPE_MIGRATIONS.length);
  const row = st.db.prepare(`SELECT entry, trust, added_sources, withdrawn_at, parents, echo FROM corroborations`).get();
  assert.deepEqual({ ...row }, { entry: "m-1", trust: null, added_sources: null, withdrawn_at: null, parents: null, echo: null });
});

await test("a Registry from before versioning (no version, no prefix column) is migrated in place", async () => {
  const reg = storage();
  reg.db.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); INSERT INTO meta VALUES ('session', '7')`);
  reg.db.exec(`CREATE TABLE scopes (id TEXT PRIMARY KEY, label TEXT, client TEXT, kind TEXT); INSERT INTO scopes VALUES ('acme', 'Acme', 'Acme', 'matter')`);
  S.migrate(reg, S.REGISTRY_MIGRATIONS);
  assert.ok(columns(reg, "scopes").includes("prefix"), "the column the old try/catch ALTER added");
  assert.deepEqual(reg.db.prepare(`SELECT id, prefix FROM scopes`).all().map((r) => ({ ...r })), [{ id: "acme", prefix: null }], "rows kept");
  assert.equal(reg.db.prepare(`SELECT v FROM meta WHERE k = 'session'`).get().v, "7", "counters kept");
  assert.equal(version(reg), S.REGISTRY_MIGRATIONS.length);
});

await test("running again changes nothing", async () => {
  const reg = storage();
  S.migrate(reg, S.REGISTRY_MIGRATIONS);
  let ran = 0;
  const more = [...S.REGISTRY_MIGRATIONS, { version: S.REGISTRY_MIGRATIONS.length + 1, name: "count", up: () => ran++ }];
  S.migrate(reg, more);
  S.migrate(reg, more);
  assert.equal(ran, 1, "each migration runs once");
  assert.equal(version(reg), S.REGISTRY_MIGRATIONS.length + 1);
});

await test("a failed migration rolls back and leaves the version where it was", async () => {
  const st = storage();
  S.migrate(st, S.SCOPE_MIGRATIONS);
  const n = S.SCOPE_MIGRATIONS.length;
  const bad = [...S.SCOPE_MIGRATIONS, { version: n + 1, name: "half", up: (sql) => { sql.exec(`CREATE TABLE half (x)`); throw new Error("boom"); } }];
  assert.throws(() => S.migrate(st, bad), /boom/);
  assert.equal(version(st), n);
  assert.ok(!tables(st).includes("half"), "nothing of it stays");
});

await test("data from a newer deploy, or a misnumbered list, is refused", async () => {
  const st = storage();
  S.migrate(st, [...S.SCOPE_MIGRATIONS, { version: S.SCOPE_MIGRATIONS.length + 1, name: "next", up: () => {} }]);
  assert.throws(() => S.migrate(st, S.SCOPE_MIGRATIONS), /newer than this code knows/);
  assert.throws(() => S.migrate(storage(), [{ version: 2, name: "skip", up: () => {} }]), /numbered 1, 2, 3/);
});

console.log(`${passed} passed`);
