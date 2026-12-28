// Versioned schema migrations for the Durable Objects. Each DO stores its schema version in its
// meta table (k = 'schema_version') and, when it starts, applies every migration above that
// version in order, each in its own transaction with the version bump. Add a change to a DO's
// schema as a new migration at the end of its list; never edit or reorder one that has shipped,
// because objects already past it will never run it again.

/** The subset of SqlStorage the migrations use. */
export interface Sql {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}
export interface Storage {
  sql: Sql;
  transactionSync<T>(fn: () => T): T;
}
export interface Migration {
  version: number;
  name: string;
  up(sql: Sql): void;
}

const hasColumn = (sql: Sql, table: string, column: string) =>
  (sql.exec(`SELECT name FROM pragma_table_info(?)`, table).toArray() as { name: string }[]).some((c) => c.name === column);

/**
 * Bring an object's storage up to the latest migration and return its schema version. Refuses to
 * run (throws) when the stored version is newer than this code knows, so an older deploy never
 * writes to data a newer one has migrated.
 */
export function migrate(storage: Storage, migrations: Migration[]): number {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migration ${m.name} is numbered ${m.version}; migrations must be numbered 1, 2, 3, … in order`);
  });
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
  const row = sql.exec(`SELECT v FROM meta WHERE k = 'schema_version'`).toArray()[0] as { v: string } | undefined;
  let version = row ? Number(row.v) : 0;
  const latest = migrations.length;
  if (version > latest) throw new Error(`This object's schema is version ${version}, newer than this code knows (${latest}). Deploy the newer code.`);
  for (const m of migrations.slice(version)) {
    storage.transactionSync(() => {
      m.up(sql);
      sql.exec(`INSERT INTO meta VALUES ('schema_version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, String(m.version));
    });
    version = m.version;
  }
  return version;
}

// Migration 1 of each list is the schema as it stood before versioning, written with IF NOT
// EXISTS, so objects created earlier (stored version 0, tables already there) pass through it.

export const REGISTRY_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "baseline",
    up(sql) {
      sql.exec(`CREATE TABLE IF NOT EXISTS scopes (id TEXT PRIMARY KEY, label TEXT, client TEXT, kind TEXT, prefix TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, scope TEXT, agent TEXT, supervisor TEXT, status TEXT, started_at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS walls (supervisor TEXT, scope TEXT, reason TEXT, at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, session TEXT, ref TEXT, title TEXT, at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, kind TEXT, session TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS audit (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, action TEXT, scope TEXT, outcome TEXT, detail TEXT)`);
      // The space's signing keys, each wrapped under the master key (see keys.ts). Never returned unwrapped.
      sql.exec(`CREATE TABLE IF NOT EXISTS signing_keys (kid TEXT PRIMARY KEY, alg TEXT, state TEXT, wrapped TEXT, kek_id TEXT, created_at INTEGER, changed_at INTEGER, by TEXT)`);
    },
  },
  {
    version: 2,
    name: "scopes.prefix for spaces created before prefixes were stored",
    up(sql) {
      if (!hasColumn(sql, "scopes", "prefix")) sql.exec(`ALTER TABLE scopes ADD COLUMN prefix TEXT`);
    },
  },
  {
    version: 3,
    name: "usage and quotas (task #31)",
    up(sql) {
      // Metering: counts per period ("2026-12" for a calendar month in UTC, "min:<epoch minute>" for
      // the current minute) and kind (requests, writes, recalls). Quotas: limits the operator set.
      sql.exec(`CREATE TABLE IF NOT EXISTS usage (period TEXT, kind TEXT, n INTEGER, PRIMARY KEY (period, kind))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS quotas (k TEXT PRIMARY KEY, v INTEGER)`);
    },
  },
  {
    version: 4,
    name: "retention policy (task #32)",
    up(sql) {
      // Days to keep each kind, per space; no rows means nothing is pruned.
      sql.exec(`CREATE TABLE IF NOT EXISTS retention (k TEXT PRIMARY KEY, days REAL)`);
    },
  },
];

export const SCOPE_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "baseline",
    up(sql) {
      sql.exec(`CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, kind TEXT, title TEXT, body TEXT, status TEXT, trust TEXT, derivation TEXT,
        origin_agent TEXT, origin_session TEXT, origin_supervisor TEXT, origin_step INTEGER,
        version INTEGER, created_at INTEGER, updated_at INTEGER, signature TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS conflicts (id TEXT PRIMARY KEY, a TEXT, b TEXT, reason TEXT, status TEXT, resolution TEXT, reviewer TEXT, at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS entry_versions (id TEXT, version INTEGER, status TEXT, body TEXT, actor TEXT, note TEXT, at INTEGER, PRIMARY KEY (id, version))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, uri TEXT, hash TEXT, kind TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS entry_sources (entry TEXT, source TEXT, PRIMARY KEY (entry, source))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS entry_parents (entry TEXT, parent TEXT, PRIMARY KEY (entry, parent))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS receipts (n INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT, version INTEGER, session TEXT, step INTEGER, rank INTEGER, at INTEGER)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, from_ref TEXT, title TEXT, original TEXT, proposed TEXT, removed TEXT, status TEXT, reviewer TEXT, entry TEXT, at INTEGER)`);
      // Every judgment the judge made on a write, kept for audit and for calibrating thresholds.
      sql.exec(`CREATE TABLE IF NOT EXISTS relations (n INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT, b TEXT, relation TEXT, confidence REAL, judge TEXT, fallback TEXT, ms INTEGER, action TEXT, at INTEGER)`);
      // A write judged to duplicate an existing entry: its origin and sources, kept on that entry.
      sql.exec(`CREATE TABLE IF NOT EXISTS corroborations (n INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT, agent TEXT, session TEXT, supervisor TEXT, step INTEGER, sources TEXT, judge TEXT, confidence REAL, at INTEGER)`);
      // Pairs the judge wasn't sure about. No action was taken; the agent was told and decides.
      sql.exec(`CREATE TABLE IF NOT EXISTS unsure (id TEXT PRIMARY KEY, entry TEXT, other TEXT, first_rel TEXT, first_conf REAL, first_judge TEXT, second_rel TEXT, second_conf REAL, second_judge TEXT, status TEXT, decided_by TEXT, decision TEXT, at INTEGER)`);
      // Erasures: what was erased, by whom and when, never what it said. The custody record of a
      // deliberate deletion, so the chain shows an erasure rather than a gap.
      sql.exec(`CREATE TABLE IF NOT EXISTS tombstones (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, count INTEGER, up_to INTEGER)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS receipts_entry ON receipts (entry)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS entries_session ON entries (origin_session)`);
    },
  },
  {
    version: 2,
    name: "corroborations remember what they added and can be withdrawn (task #12)",
    up(sql) {
      // trust: the tier the corroborating write had. added_sources: the source ids it linked to the
      // entry that weren't there before (JSON). withdrawn_at/by: set when its session is rolled back.
      for (const [col, type] of [["trust", "TEXT"], ["added_sources", "TEXT"], ["withdrawn_at", "INTEGER"], ["withdrawn_by", "TEXT"]]) {
        if (!hasColumn(sql, "corroborations", col)) sql.exec(`ALTER TABLE corroborations ADD COLUMN ${col} ${type}`);
      }
      sql.exec(`CREATE INDEX IF NOT EXISTS corroborations_session ON corroborations (session)`);
    },
  },
  {
    version: 3,
    name: "corroborations keep their parents, and echoes are marked (task #42)",
    up(sql) {
      // parents: the memories the corroborating write was derived from (JSON ids; NULL on rows
      // written before this, whose parents were never recorded). echo: 1 when the write's session
      // had already recalled the memory, so it isn't an independent witness.
      for (const [col, type] of [["parents", "TEXT"], ["echo", "INTEGER"]]) {
        if (!hasColumn(sql, "corroborations", col)) sql.exec(`ALTER TABLE corroborations ADD COLUMN ${col} ${type}`);
      }
    },
  },
];
