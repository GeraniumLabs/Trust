// Registry: one Durable Object per demo. Owns scopes, sessions, walls, merged changes
// and the audit trail. Every read and write is authorized here before a scope is touched.

import { DurableObject } from "cloudflare:workers";
import type { SessionInfo } from "./types";
import { migrate, REGISTRY_MIGRATIONS } from "./schema";
import { jurisdictionOf, scopeStub } from "./place";
import { importWrappedKey, keks, newWrappedKey, unwrap, wrap, type KeyEnv, type WrappedKey } from "./keys";

export interface RegistryEnv extends KeyEnv {
  SCOPE: DurableObjectNamespace;
  REGISTRY: DurableObjectNamespace;
  TRUST_DEV_NO_JURISDICTION?: string; // local dev only: see src/place.ts
}

const DEMO_TTL_MS = 60 * 60 * 1000; // throwaway demos expire after an hour
const OP_LIMIT = 3000; // per-demo cap so a public demo can't be abused
const DENIED_LOG_EVERY_MS = 60_000; // at most one audit row a minute for refused tokens
const AGENT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

// Tokens are random 256-bit values. Only their SHA-256 hash is stored, so a copy of the database
// can't be replayed as credentials. The prefix says what kind of token it is, for humans and
// secret scanners; it grants nothing.
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export async function hashToken(token: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function newToken(kind: "adm" | "agt") {
  return `trust_${kind}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export interface ScopeDef {
  id: string;
  label: string;
  kind: "matter" | "project" | "precedent";
  client?: string; // names stripped when promoting to precedent
  prefix?: string; // entry ids are <prefix>-<n>; defaults to the scope id
}

export type Caller = { kind: "admin" } | { kind: "agent"; session: SessionInfo };

/** Retention settings an operator can give a space, in days. None are set by default. */
export const RETENTION_KEYS = ["audit_days", "receipts_days", "relations_days", "versions_days"] as const;
export type RetentionKey = (typeof RETENTION_KEYS)[number];
/** Per-space limits the operator can set. Unset means no limit. */
export const QUOTA_KEYS = ["requests_per_minute", "requests_per_month", "writes_per_month", "recalls_per_month"] as const;
export type QuotaKey = (typeof QUOTA_KEYS)[number];
/** What one request counts as, besides a request: a write (remember), a recall, or neither. */
export type Meter = "request" | "write" | "recall";
const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

export class Registry extends DurableObject<RegistryEnv> {
  private ready = false;

  private init() {
    if (this.ready) return;
    migrate(this.ctx.storage, REGISTRY_MIGRATIONS);
    this.ready = true;
  }

  private next(key: string): number {
    const sql = this.ctx.storage.sql;
    const row = sql.exec(`SELECT v FROM meta WHERE k = ?`, key).toArray()[0];
    const n = row ? Number(row.v) + 1 : 1;
    sql.exec(`INSERT OR REPLACE INTO meta VALUES (?, ?)`, key, String(n));
    return n;
  }

  // A demo space deletes itself after an hour and has an operation cap. A persistent space keeps
  // its memory until an admin deletes it.
  async setup(scopes: ScopeDef[], opts: { persistent?: boolean; name?: string; owner?: { id: string; login: string } } = {}) {
    this.init();
    const sql = this.ctx.storage.sql;
    if ((await this.exists())) throw new Error("this space already exists");
    for (const s of scopes) this.insertScope(s);
    sql.exec(`INSERT OR REPLACE INTO meta VALUES ('created_at', ?)`, String(Date.now()));
    sql.exec(`INSERT OR REPLACE INTO meta VALUES ('persistent', ?)`, opts.persistent ? "1" : "0");
    // Kept so the demo's expiry alarm can find its scopes (an alarm may not see the name it was reached by).
    if (this.space) sql.exec(`INSERT OR REPLACE INTO meta VALUES ('space', ?)`, this.space);
    if (opts.name) sql.exec(`INSERT OR REPLACE INTO meta VALUES ('name', ?)`, opts.name);
    if (opts.owner) {
      sql.exec(`INSERT OR REPLACE INTO meta VALUES ('owner_id', ?)`, opts.owner.id);
      sql.exec(`INSERT OR REPLACE INTO meta VALUES ('owner_login', ?)`, opts.owner.login);
    }
    if (!opts.persistent) await this.ctx.storage.setAlarm(Date.now() + DEMO_TTL_MS);
    // The admin token belongs to whoever created this space: a person, or the service acting for them.
    const adminToken = newToken("adm");
    sql.exec(`INSERT INTO tokens VALUES (?, 'admin', NULL, ?, NULL, NULL)`, await hashToken(adminToken), Date.now());
    this.log("admin", "setup", "", "ok", "space created; admin token issued");
    // The space's own signing key, made now when a master key is configured.
    await this.ensureKeyring("setup");
    return { scopes: await this.scopes(), adminToken };
  }

  /** This space's id: the name its Registry was reached by. */
  private get space() {
    return this.ctx.id.name ?? "";
  }

  /** The space's signing keys, wrapped. Read-only: an empty list means the space has no keyring yet. */
  async keyring(): Promise<WrappedKey[]> {
    this.init();
    return this.ctx.storage.sql.exec(`SELECT kid, alg, state, wrapped, kek_id, created_at FROM signing_keys ORDER BY created_at`).toArray() as any;
  }

  /**
   * Give the space a keyring if it has none and a master key is configured: a new random key as
   * current. A space created before keyrings gets one on its first write (or a re-sign), and then
   * the server-wide TRUST_SIGNING_KEY (and its previous key) join it as previous, so what they
   * signed keeps verifying until it is re-signed. A new space never holds the server key.
   * Returns the keyring, which stays empty without a master key.
   */
  async ensureKeyring(by: string): Promise<WrappedKey[]> {
    this.init();
    const existing = await this.keyring();
    if (existing.length || !this.space || !(await this.exists())) return existing;
    const [kek] = await keks(this.env);
    if (!kek) return existing;
    const keys = [await newWrappedKey(kek, this.space, "current")];
    for (const legacy of by === "setup" ? [] : [this.env.TRUST_SIGNING_KEY, this.env.TRUST_SIGNING_KEY_PREVIOUS]) {
      if (!legacy) continue;
      const k = await importWrappedKey(kek, this.space, legacy, "previous");
      if (!keys.some((x) => x.kid === k.kid)) keys.push(k);
    }
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const k of keys) sql.exec(`INSERT OR IGNORE INTO signing_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, k.kid, k.alg, k.state, k.wrapped, k.kek_id, k.created_at, now, by);
    });
    const imported = keys.slice(1).map((k) => k.kid);
    this.log(by, "signing_key", "", "ok", `space signing key ${keys[0].kid} created${imported.length ? `; server key ${imported.join(", ")} kept as previous` : ""}`);
    return this.keyring();
  }

  /** The signed-in person who created this space, if one did. */
  async owner(): Promise<{ id: string; login: string } | null> {
    this.init();
    const meta = (k: string) => (this.ctx.storage.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0] as any)?.v ?? null;
    const id = meta("owner_id");
    return id ? { id, login: meta("owner_login") } : null;
  }

  /** The keyring without key material: kid, algorithm, state, which master key wrapped it, when. */
  async keyringInfo() {
    this.init();
    return this.ctx.storage.sql.exec(`SELECT kid, alg, state, kek_id, created_at, changed_at, by FROM signing_keys ORDER BY created_at`).toArray() as any[];
  }

  /**
   * Change the space's signing key (see keys.ts):
   * - routine: a new current key; the old one becomes previous and keeps verifying until a re-sign.
   * - compromised: a new current key; the old one is revoked and stops verifying at once (and any
   *   previous keys with it), so what it signed can only be re-signed by someone vouching for it.
   * - migrate: only give a space from before keyrings its keyring (as its first write would).
   * - rewrap: no new key; every key is re-wrapped under the current master key, after TRUST_KEK
   *   moved to TRUST_KEK_PREVIOUS. Every other reason rewraps too.
   * Returns the keyring without key material.
   */
  async rotateKey(reason: "routine" | "compromised" | "migrate" | "rewrap", by: string) {
    this.init();
    if (!(await this.exists())) throw new Error("Unknown space");
    const all = await keks(this.env);
    if (!all.length) throw new Error("No master key is configured (TRUST_KEK), so this space can't have its own signing keys.");
    const sql = this.ctx.storage.sql;
    const had = (await this.keyring()).length > 0;
    await this.ensureKeyring(by);
    const kek = all[0];
    // Re-wrap every key still wrapped under an older master key.
    const rewrapped: string[] = [];
    for (const k of await this.keyring()) {
      if (k.kek_id === kek.id || k.state === "revoked") continue;
      const raw = await unwrap(all, this.space, k);
      if (!raw) continue; // wrapped under a master key this server no longer holds: left as it is
      sql.exec(`UPDATE signing_keys SET wrapped = ?, kek_id = ?, changed_at = ?, by = ? WHERE kid = ?`, await wrap(kek, this.space, k.kid, raw), kek.id, Date.now(), by, k.kid);
      rewrapped.push(k.kid);
    }
    if (rewrapped.length) this.log(by, "signing_key", "", "ok", `re-wrapped ${rewrapped.join(", ")} under master key ${kek.id}`);
    if ((reason === "routine" || reason === "compromised") && had) {
      const next = await newWrappedKey(kek, this.space, "current");
      const now = Date.now();
      const old = (sql.exec(`SELECT kid FROM signing_keys WHERE state = 'current'`).toArray() as any[]).map((r) => r.kid as string);
      const dropped = reason === "compromised" ? (sql.exec(`SELECT kid FROM signing_keys WHERE state = 'previous'`).toArray() as any[]).map((r) => r.kid as string) : [];
      this.ctx.storage.transactionSync(() => {
        if (reason === "compromised") sql.exec(`UPDATE signing_keys SET state = 'revoked', wrapped = '', changed_at = ?, by = ? WHERE state IN ('current', 'previous')`, now, by);
        else sql.exec(`UPDATE signing_keys SET state = 'previous', changed_at = ?, by = ? WHERE state = 'current'`, now, by);
        sql.exec(`INSERT INTO signing_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, next.kid, next.alg, next.state, next.wrapped, next.kek_id, next.created_at, now, by);
      });
      this.log(by, "signing_key", "", "ok", reason === "compromised"
        ? `signing key ${next.kid} made; ${[...old, ...dropped].join(", ")} revoked (compromised)`
        : `signing key ${next.kid} made; ${old.join(", ")} kept as previous until re-signed`);
    }
    return this.keyringInfo();
  }

  /** Delete the previous keys, once a full re-sign has moved every memory off them. */
  async dropPreviousKeys(by: string) {
    this.init();
    const kids = (this.ctx.storage.sql.exec(`SELECT kid FROM signing_keys WHERE state = 'previous'`).toArray() as any[]).map((r) => r.kid as string);
    if (!kids.length) return [];
    this.ctx.storage.sql.exec(`DELETE FROM signing_keys WHERE state = 'previous'`);
    this.log(by, "signing_key", "", "ok", `previous signing keys ${kids.join(", ")} deleted: every memory is re-signed`);
    return kids;
  }

  /** A new admin token for the space's owner; every earlier admin token stops working. */
  async newAdminKey(by: string): Promise<string> {
    this.init();
    const sql = this.ctx.storage.sql;
    sql.exec(`UPDATE tokens SET revoked_at = ? WHERE kind = 'admin' AND revoked_at IS NULL`, Date.now());
    const token = newToken("adm");
    sql.exec(`INSERT INTO tokens VALUES (?, 'admin', NULL, ?, NULL, NULL)`, await hashToken(token), Date.now());
    this.log(by, "admin_key", "", "ok", "new admin token issued; earlier ones revoked");
    return token;
  }

  // A person's own list of spaces, on a registry instance named "__user:<github id>".
  async own(space: string, name: string) {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS owned (space TEXT PRIMARY KEY, name TEXT, created_at INTEGER)`);
    sql.exec(`INSERT OR REPLACE INTO owned VALUES (?, ?, ?)`, space, name, Date.now());
  }
  async disown(space: string) {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS owned (space TEXT PRIMARY KEY, name TEXT, created_at INTEGER)`);
    sql.exec(`DELETE FROM owned WHERE space = ?`, space);
  }
  async owned(): Promise<{ space: string; name: string; created_at: number }[]> {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS owned (space TEXT PRIMARY KEY, name TEXT, created_at INTEGER)`);
    return sql.exec(`SELECT * FROM owned ORDER BY created_at DESC`).toArray() as any;
  }

  // Who is calling. Returns null for a missing, unknown, expired or revoked token.
  async authenticate(token: string | null): Promise<Caller | null> {
    this.init();
    if (!token) return null;
    const sql = this.ctx.storage.sql;
    const row = sql.exec(`SELECT * FROM tokens WHERE hash = ?`, await hashToken(token)).toArray()[0] as any;
    if (!row || row.revoked_at || (row.expires_at && Number(row.expires_at) < Date.now())) {
      this.logDeniedToken(row ? (row.revoked_at ? "revoked token" : "expired token") : "unknown token");
      return null;
    }
    if (row.kind === "admin") return { kind: "admin" };
    const session = sql.exec(`SELECT * FROM sessions WHERE id = ?`, row.session).toArray()[0] as unknown as SessionInfo | undefined;
    return session ? { kind: "agent", session } : null;
  }

  // A refused token is counted every time but written to the audit at most once a minute, with how
  // many more came since the last row, so junk tokens can't grow the audit table without limit.
  private logDeniedToken(reason: string) {
    const sql = this.ctx.storage.sql;
    const meta = (k: string) => Number((sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0] as any)?.v ?? 0);
    const n = this.next("denied_tokens");
    const now = Date.now();
    if (now - meta("denied_logged_at") < DENIED_LOG_EVERY_MS) return;
    const more = n - meta("denied_logged_n") - 1;
    this.log("unknown", "authenticate", "", "denied", more > 0 ? `${reason} (and ${more} more refused since the last row)` : reason);
    sql.exec(`INSERT OR REPLACE INTO meta VALUES ('denied_logged_at', ?)`, String(now));
    sql.exec(`INSERT OR REPLACE INTO meta VALUES ('denied_logged_n', ?)`, String(n));
  }

  // Ends a session and revokes its token. Its memories stay; it can't act again.
  async endSession(sessionId: string, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    const s = sql.exec(`SELECT * FROM sessions WHERE id = ?`, sessionId).toArray()[0] as any;
    if (!s) throw new Error("unknown session");
    sql.exec(`UPDATE sessions SET status = 'ended' WHERE id = ?`, sessionId);
    sql.exec(`UPDATE tokens SET revoked_at = ? WHERE session = ? AND revoked_at IS NULL`, Date.now(), sessionId);
    this.log(actor, "end_session", s.scope, "ok", `${sessionId} ended; token revoked`);
    return { id: sessionId, status: "ended" };
  }

  private insertScope(s: ScopeDef) {
    this.ctx.storage.sql.exec(`INSERT INTO scopes (id, label, client, kind, prefix) VALUES (?, ?, ?, ?, ?)`, s.id, s.label, s.client ?? "", s.kind, s.prefix ?? s.id);
  }

  async scopes(): Promise<ScopeDef[]> {
    this.init();
    return this.ctx.storage.sql.exec(`SELECT * FROM scopes`).toArray() as any[];
  }

  async addScope(s: ScopeDef) {
    this.init();
    if (this.ctx.storage.sql.exec(`SELECT 1 FROM scopes WHERE id = ?`, s.id).toArray().length) throw new Error(`scope ${s.id} already exists`);
    this.insertScope(s);
    this.log("admin", "add_scope", s.id, "ok", `${s.kind}: ${s.label}`);
    return s;
  }

  async info() {
    this.init();
    const meta = (k: string) => (this.ctx.storage.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0] as any)?.v ?? null;
    const audited = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM audit WHERE action = 'authenticate'`).one().n as number;
    return {
      name: meta("name"), persistent: meta("persistent") === "1", created_at: Number(meta("created_at")), scopes: await this.scopes(),
      // Where this space's data lives: the jurisdiction its id names (null: unrestricted), and whether
      // the runtime confirms this object is held to it (false only in local dev, which can't).
      jurisdiction: jurisdictionOf(this.space) ?? null,
      ...(jurisdictionOf(this.space) ? { enforced: this.ctx.id.jurisdiction === jurisdictionOf(this.space) } : {}),
      // Authenticated operations so far (a demo stops at OP_LIMIT), and refused tokens: how many, and how many audit rows they took.
      ops: Number(meta("ops") ?? 0), ...(meta("persistent") === "1" ? {} : { op_limit: OP_LIMIT }),
      refused_tokens: { count: Number(meta("denied_tokens") ?? 0), audit_rows: audited },
    };
  }

  // Deletes the space's registry (sessions, tokens, walls, audit). The caller deletes each scope's
  // store first (see DELETE /api/spaces/:id), so a failure partway leaves the registry, and with it
  // a way to retry, rather than scope data nothing can reach. Returns the scope ids it had.
  async destroy() {
    this.init();
    const ids = (await this.scopes()).map((s) => s.id);
    await this.ctx.storage.deleteAll();
    this.ready = false;
    return ids;
  }

  async exists() {
    this.init();
    return this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM scopes`).one().n as number > 0;
  }

  /**
   * Rate limiting, on a registry instance used only as a counter (named "__limit:…"): records a
   * hit and says whether it's within `limit` per `windowMs`. A limit of 0 means no limit.
   */
  async hit(limit: number, windowMs: number): Promise<{ ok: boolean; count: number; retryAfter: number }> {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS hits (at INTEGER)`);
    const now = Date.now();
    sql.exec(`DELETE FROM hits WHERE at < ?`, now - windowMs);
    const rows = sql.exec(`SELECT at FROM hits ORDER BY at`).toArray() as any[];
    if (limit > 0 && rows.length >= limit) return { ok: false, count: rows.length, retryAfter: Math.ceil((rows[0].at + windowMs - now) / 1000) };
    sql.exec(`INSERT INTO hits VALUES (?)`, now);
    return { ok: true, count: rows.length + 1, retryAfter: 0 };
  }

  // ---------- retention (opt-in per space) ----------
  // The policy is the retention table (schema migration 4). Days may be fractional. A missing key
  // keeps that kind forever; with no policy at all nothing is pruned.

  async retention(): Promise<{ policy: Partial<Record<RetentionKey, number>>; pruned_at: number | null }> {
    this.init();
    const sql = this.ctx.storage.sql;
    const policy: Partial<Record<RetentionKey, number>> = {};
    for (const r of sql.exec(`SELECT k, days FROM retention`).toArray() as any[]) policy[r.k as RetentionKey] = Number(r.days);
    const at = (sql.exec(`SELECT v FROM meta WHERE k = 'pruned_at'`).toArray()[0] as any)?.v;
    return { policy, pruned_at: at ? Number(at) : null };
  }

  /** Set some of the retention policy: days above 0, or 0 / null to keep that kind forever. Keys left out stay. */
  async setRetention(patch: Record<string, unknown>, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    for (const k of Object.keys(patch)) if (!(RETENTION_KEYS as readonly string[]).includes(k)) throw new Error(`Unknown retention setting ${k}: use ${RETENTION_KEYS.join(", ")}`);
    for (const [k, v] of Object.entries(patch)) if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) throw new Error(`${k} must be a number of days, 0 or null to keep forever`);
    this.ctx.storage.transactionSync(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (!v) sql.exec(`DELETE FROM retention WHERE k = ?`, k);
        else sql.exec(`INSERT INTO retention VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET days = excluded.days`, k, v);
      }
    });
    this.log(actor, "set_retention", "", "ok", JSON.stringify(patch));
    return this.retention();
  }

  /**
   * Whether this space is due a prune: it has a policy and wasn't pruned in the last day. Claims
   * the run (records the time) when it is, so concurrent requests don't prune twice.
   */
  async claimPrune(force = false) {
    const { policy, pruned_at } = await this.retention();
    if (!Object.keys(policy).length) return null;
    if (!force && pruned_at && Date.now() - pruned_at < 86_400_000) return null;
    this.ctx.storage.sql.exec(`INSERT INTO meta VALUES ('pruned_at', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, String(Date.now()));
    return policy;
  }

  /** The Registry's own share of a prune: audit rows older than audit_days. */
  async pruneAudit(days: number | undefined, batch = 5000) {
    this.init();
    const sql = this.ctx.storage.sql;
    let n = 0;
    if (days && days > 0) n = sql.exec(`DELETE FROM audit WHERE n IN (SELECT n FROM audit WHERE at < ? LIMIT ?) RETURNING 1`, Date.now() - days * 86_400_000, batch).toArray().length;
    return n;
  }

  async logPrune(actor: string, detail: string) {
    this.init();
    this.log(actor, "prune", "", "ok", detail);
  }

  // ---------- quotas and metering ----------

  private quotaMap(): Partial<Record<QuotaKey, number>> {
    const out: Partial<Record<QuotaKey, number>> = {};
    for (const r of this.ctx.storage.sql.exec(`SELECT k, v FROM quotas`).toArray() as any[]) out[r.k as QuotaKey] = Number(r.v);
    return out;
  }

  private used(period: string, kind: string): number {
    return Number((this.ctx.storage.sql.exec(`SELECT n FROM usage WHERE period = ? AND kind = ?`, period, kind).toArray()[0] as any)?.n ?? 0);
  }

  /**
   * Meter one authenticated request to this space, against the operator's quotas. Every request
   * counts once; a write (remember) or a recall also counts as one. A request over a quota is
   * refused and not counted, so a throttled client doesn't push its own limit further away.
   */
  async meter(kind: Meter): Promise<{ ok: true } | { ok: false; quota: QuotaKey; limit: number; used: number; retryAfter: number }> {
    this.init();
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const month = monthOf(now);
    const minute = `min:${Math.floor(now / 60_000)}`;
    const q = this.quotaMap();
    const toNextMonth = () => { const d = new Date(now); return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - now) / 1000); };
    const checks: [QuotaKey, string, string, () => number][] = [
      ["requests_per_minute", minute, "requests", () => Math.ceil((60_000 - (now % 60_000)) / 1000)],
      ["requests_per_month", month, "requests", toNextMonth],
      ...(kind === "write" ? [["writes_per_month", month, "writes", toNextMonth] as [QuotaKey, string, string, () => number]] : []),
      ...(kind === "recall" ? [["recalls_per_month", month, "recalls", toNextMonth] as [QuotaKey, string, string, () => number]] : []),
    ];
    for (const [key, period, k, retry] of checks) {
      const limit = q[key];
      if (!limit) continue;
      const used = this.used(period, k);
      if (used >= limit) return { ok: false, quota: key, limit, used, retryAfter: retry() };
    }
    const bump = (period: string, k: string) => sql.exec(`INSERT INTO usage VALUES (?, ?, 1) ON CONFLICT (period, kind) DO UPDATE SET n = n + 1`, period, k);
    this.ctx.storage.transactionSync(() => {
      sql.exec(`DELETE FROM usage WHERE period LIKE 'min:%' AND period != ?`, minute);
      bump(minute, "requests");
      bump(month, "requests");
      if (kind === "write") bump(month, "writes");
      if (kind === "recall") bump(month, "recalls");
    });
    return { ok: true };
  }

  /** This month's counts, the last twelve months, and the quotas in force (a missing key is no limit). */
  async usage() {
    this.init();
    const sql = this.ctx.storage.sql;
    const months = new Map<string, { month: string; requests: number; writes: number; recalls: number }>();
    for (const r of sql.exec(`SELECT period, kind, n FROM usage WHERE period NOT LIKE 'min:%' ORDER BY period DESC`).toArray() as any[]) {
      const m = months.get(r.period) ?? { month: r.period, requests: 0, writes: 0, recalls: 0 };
      (m as any)[r.kind] = Number(r.n);
      months.set(r.period, m);
    }
    const month = monthOf(Date.now());
    return {
      month,
      usage: months.get(month) ?? { month, requests: 0, writes: 0, recalls: 0 },
      months: [...months.values()].slice(0, 12),
      quotas: this.quotaMap(),
    };
  }

  // ---------- judge choice (per space) ----------
  // The name of the judge profile the operator chose for this space (TRUST_JUDGE_PROFILES), or
  // "default" for the server's own judge settings. The Worker checks the name exists.

  async judgeProfile(): Promise<string> {
    this.init();
    return ((this.ctx.storage.sql.exec(`SELECT v FROM meta WHERE k = 'judge_profile'`).toArray()[0] as any)?.v as string) ?? "default";
  }

  async setJudgeProfile(profile: string, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    if (profile === "default") sql.exec(`DELETE FROM meta WHERE k = 'judge_profile'`);
    else sql.exec(`INSERT INTO meta VALUES ('judge_profile', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, profile);
    this.log(actor, "set_judge", "", "ok", profile);
    return profile;
  }

  /**
   * Set some of the space's quotas (the operator's control plane, e.g. from a plan or a spend cap).
   * Each value is a whole number above 0, or null or 0 to remove that limit. Keys left out stay.
   */
  async setQuotas(patch: Record<string, unknown>, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    for (const k of Object.keys(patch)) if (!(QUOTA_KEYS as readonly string[]).includes(k)) throw new Error(`Unknown quota ${k}: use ${QUOTA_KEYS.join(", ")}`);
    for (const [k, v] of Object.entries(patch)) {
      if (v !== null && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) throw new Error(`${k} must be a whole number, 0 or null for no limit`);
    }
    this.ctx.storage.transactionSync(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (!v) sql.exec(`DELETE FROM quotas WHERE k = ?`, k);
        else sql.exec(`INSERT INTO quotas VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, k, v);
      }
    });
    this.log(actor, "set_quotas", "", "ok", JSON.stringify(patch));
    return this.usage();
  }

  async countOp() {
    this.init();
    const n = this.next("ops");
    const persistent = (this.ctx.storage.sql.exec(`SELECT v FROM meta WHERE k = 'persistent'`).toArray()[0] as any)?.v === "1";
    if (!persistent && n > OP_LIMIT) throw new Error("This demo has reached its operation limit. Start a new demo.");
    return n;
  }

  // Only the admin can start a session: the agent's name, supervisor and scope are fixed here,
  // and every memory it writes carries them. The token is returned once and never stored.
  // A durable session's token has no expiry (for a long-lived MCP client config); it works until
  // the session is ended, which revokes it.
  async startSession(scope: string, agent: string, supervisor: string, opts: { durable?: boolean } = {}): Promise<SessionInfo & { token: string; token_expires_at: number | null }> {
    this.init();
    const sql = this.ctx.storage.sql;
    if (!sql.exec(`SELECT 1 FROM scopes WHERE id = ?`, scope).toArray().length) throw new Error(`Unknown scope ${scope}`);
    const walled = sql.exec(`SELECT reason FROM walls WHERE supervisor = ? AND scope = ?`, supervisor, scope).toArray()[0];
    if (walled) {
      this.log(agent, "start_session", scope, "denied", `${supervisor} is walled off: ${walled.reason}`);
      throw new Error(`${supervisor} is walled off from ${scope}`);
    }
    const id = `s-${this.next("session")}`;
    const s: SessionInfo = { id, scope, agent, supervisor, status: "active", started_at: Date.now() };
    if (!agent?.trim() || !supervisor?.trim()) throw new Error("agent and supervisor are required");
    sql.exec(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)`, s.id, s.scope, s.agent, s.supervisor, s.status, s.started_at);
    const token = newToken("agt");
    const expires = opts.durable ? null : Date.now() + AGENT_TOKEN_TTL_MS;
    sql.exec(`INSERT INTO tokens VALUES (?, 'agent', ?, ?, ?, NULL)`, await hashToken(token), id, Date.now(), expires);
    this.log(agent, "start_session", scope, "ok", `${id} supervised by ${supervisor}${opts.durable ? " (durable)" : ""}`);
    return { ...s, token, token_expires_at: expires };
  }

  // The one place access is decided. Checked on every call, so a new wall applies immediately.
  async authorize(sessionId: string, scope: string, action: "read" | "write") {
    this.init();
    const sql = this.ctx.storage.sql;
    const s = sql.exec(`SELECT * FROM sessions WHERE id = ?`, sessionId).toArray()[0] as unknown as SessionInfo | undefined;
    if (!s) return { ok: false, reason: "unknown session" } as const;
    if (s.status !== "active") {
      const why = s.status === "ended" ? "session has ended" : "session paused by a wall";
      this.log(s.agent, action, scope, "denied", `${s.id}: ${why}`);
      return { ok: false, reason: why, session: s } as const;
    }
    const target = sql.exec(`SELECT * FROM scopes WHERE id = ?`, scope).toArray()[0] as any;
    if (!target) return { ok: false, reason: "unknown scope", session: s } as const;
    const own = scope === s.scope;
    const precedentRead = target.kind === "precedent" && action === "read";
    if (!own && !precedentRead) {
      // Log against the caller's own scope, without revealing anything about the target's contents.
      this.log(s.agent, action, s.scope, "denied", `${s.id} (bound to ${s.scope}) tried to ${action} another matter`);
      return { ok: false, reason: `session is bound to ${s.scope}`, session: s } as const;
    }
    return { ok: true, session: s, advisory: precedentRead } as const;
  }

  async addWall(supervisor: string, scope: string, reason: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    sql.exec(`INSERT INTO walls VALUES (?, ?, ?, ?)`, supervisor, scope, reason, Date.now());
    const paused = sql.exec(`SELECT id FROM sessions WHERE supervisor = ? AND scope = ? AND status = 'active'`, supervisor, scope).toArray().map((r: any) => r.id as string);
    sql.exec(`UPDATE sessions SET status = 'paused' WHERE supervisor = ? AND scope = ? AND status = 'active'`, supervisor, scope);
    this.log("admin", "add_wall", scope, "ok", `${supervisor}: ${reason}; paused ${paused.join(", ") || "no sessions"}`);
    return { paused };
  }

  async recordChange(sessionId: string, ref: string, title: string) {
    this.init();
    const id = `ch-${this.next("change")}`;
    this.ctx.storage.sql.exec(`INSERT INTO changes VALUES (?, ?, ?, ?, ?)`, id, sessionId, ref, title, Date.now());
    return { id, session: sessionId, ref, title };
  }

  async changesFor(sessionIds: string[]) {
    this.init();
    if (!sessionIds.length) return [];
    const marks = sessionIds.map(() => "?").join(",");
    return this.ctx.storage.sql.exec(`SELECT * FROM changes WHERE session IN (${marks})`, ...sessionIds).toArray() as any[];
  }

  async state() {
    this.init();
    const sql = this.ctx.storage.sql;
    return {
      scopes: sql.exec(`SELECT * FROM scopes`).toArray(),
      sessions: sql.exec(`SELECT * FROM sessions ORDER BY started_at`).toArray(),
      walls: sql.exec(`SELECT * FROM walls`).toArray(),
      changes: sql.exec(`SELECT * FROM changes ORDER BY at`).toArray(),
      audit: sql.exec(`SELECT * FROM audit ORDER BY n DESC LIMIT 50`).toArray(),
    };
  }

  /** Sessions, merges and the audit trail as activity events, newest first, before `before` (see Scope.activity). */
  async activity(limit: number, before = Number.MAX_SAFE_INTEGER) {
    this.init();
    const sql = this.ctx.storage.sql;
    // The newest `limit` rows before the cursor, plus every row tied with the last one's time.
    const newest = (table: string, where: string) =>
      sql.exec(`SELECT * FROM ${table} WHERE ${where} at < ?1 AND at >= IFNULL((SELECT at FROM ${table} WHERE ${where} at < ?1 ORDER BY at DESC LIMIT 1 OFFSET ?2), 0) ORDER BY at DESC`, before, limit - 1).toArray() as any[];
    const out: any[] = [];
    // "authenticate" rows are unknown-token noise; refusals that matter are logged by authorize.
    for (const r of newest("audit", "action != 'authenticate' AND")) {
      out.push({ at: r.at, kind: r.outcome === "denied" || r.outcome === "rejected" ? "refused" : r.action === "start_session" ? "session" : r.action === "end_session" ? "session_end" : r.action === "source_changed" ? "source_changed" : "admin", actor: r.actor, action: r.action, scope: r.scope, outcome: r.outcome, detail: r.detail });
    }
    for (const c of newest("changes", "")) {
      out.push({ at: c.at, kind: "change", session: c.session, ref: c.ref, detail: c.title });
    }
    return out;
  }

  async logEvent(actor: string, action: string, scope: string, outcome: string, detail: string) {
    this.init();
    this.log(actor, action, scope, outcome, detail);
  }

  private log(actor: string, action: string, scope: string, outcome: string, detail: string) {
    this.ctx.storage.sql.exec(`INSERT INTO audit (at, actor, action, scope, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)`, Date.now(), actor, action, scope, outcome, detail);
  }

  // A demo's hour is up: delete its scopes first, then the registry. Scopes no longer expire on
  // their own (a persistent space's scope must never), so the registry is what removes a demo's
  // memory. If a scope can't be deleted the alarm throws and is retried, with the registry intact.
  async alarm() {
    this.init();
    const space = (this.ctx.storage.sql.exec(`SELECT v FROM meta WHERE k = 'space'`).toArray()[0] as any)?.v ?? this.space;
    if (space) {
      for (const s of await this.scopes()) await (scopeStub(this.env, space, s.id) as any).destroy();
    }
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }
}
