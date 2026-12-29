// Scope: one Durable Object per scope (a matter, a project, or the firm precedent library).
// Its SQLite database is the source of truth: current entries, an append-only version
// history, sources with content hashes, derivation links, and recall receipts.

import { DurableObject } from "cloudflare:workers";
import type { Corroboration, Derivation, Entry, RememberInput, SourceRef, Status, TrustTier, UnsureNote } from "./types";
import { hmacHex, hmacKey, keks, keyId, unwrap, type KeyEnv, type SigningKey, type WrappedKey } from "./keys";
import { migrate, SCOPE_MIGRATIONS } from "./schema";
import { newestPage, pageOf, PAGE_MAX, splitCursor } from "./page";
import { registryStub } from "./place";
import { egressOf, envForProfile, isUnsure, judgeProfiles, makeJudge, makeSecondJudge, resolveJudge, type ProfileEnv, RELATIONS, thresholdsFor, unsureBelow, type Judge, type JudgeEnv, type Judgment, type MemoryText, type Relation, type Thresholds } from "./judge";

const TRUST_WEIGHT: Record<TrustTier, number> = { reviewed: 3, sourced: 2, unverified: 1 };
// Flagged entries are still recalled, but ranked below clean ones and labeled.
const STATUS_PENALTY: Record<string, number> = { active: 0, contested: 1.5, stale: 1.5, superseded: 2.5 };
const TRUST_RANK: Record<TrustTier, number> = { unverified: 0, sourced: 1, reviewed: 2 };
// A memory in one of these is no longer relied on (recall hides it), so it lends no trust.
const FALLEN: Status[] = ["quarantined", "retracted"];
/** A memory whose trust was worked out again because a parent of a corroboration fell. */
type Retrusted = { entry: string; trust: { from: TrustTier; to: TrustTier } };

const NEIGHBOURS = 5;

interface ScopeEnv extends JudgeEnv, KeyEnv {
  // Memories are signed with the space's own key, from its keyring in the Registry (see keys.ts),
  // when TRUST_KEK (the master key) is configured. A space without a keyring yet signs with
  // TRUST_SIGNING_KEY, the server-wide key, and verifies with it and TRUST_SIGNING_KEY_PREVIOUS.
  // With neither, nothing is signed and every verify answers valid: false: there is no built-in key.
  REGISTRY: DurableObjectNamespace;
  TRUST_DEV_NO_JURISDICTION?: string; // local dev only: see src/place.ts
}

const NO_KEY = "No signing key is configured (TRUST_KEK or TRUST_SIGNING_KEY), so this server can't sign or verify memories.";
const KEK_MISSING = "This space has its own signing keys, but the master key that unwraps them (TRUST_KEK) isn't configured here, so this server can't sign or verify its memories.";

/** The keys this scope signs and verifies with: its space's keyring, or the server key. */
interface Keys {
  current: SigningKey | null;
  byKid: Map<string, SigningKey>;
  revoked: Set<string>;
  source: "keyring" | "server";
  missing?: string; // why there is no current key
}

export class Scope extends DurableObject<ScopeEnv> {
  private ready = false;
  private fts = false;
  private judgeImpl: Judge | null = null;
  private secondImpl: Judge | null | undefined;
  // Entries whose status changed since they were last signed; signPending() re-signs them.
  private unsigned = new Set<string>();
  // The space's keyring, unwrapped, for this object's lifetime. reloadKeys() drops it after a rotation.
  private keyCache: Keys | null = null;

  // The judge settings for this scope's space: the profile the operator chose for it
  // (TRUST_JUDGE_PROFILES), or the server's own. Read from the Registry once per object lifetime;
  // reloadJudge() drops it when the operator changes the space's judge.
  private judgeEnvCache: { profile: string; env: JudgeEnv } | null = null;

  private async judgeEnv() {
    if (this.judgeEnvCache) return this.judgeEnvCache;
    let profile = "default";
    if (this.space) profile = (await (registryStub(this.env, this.space) as any).judgeProfile().catch(() => null)) ?? "default";
    return (this.judgeEnvCache = { profile, env: envForProfile(this.env as unknown as ProfileEnv, profile) });
  }

  private async judge(): Promise<Judge> {
    return (this.judgeImpl ??= makeJudge((await this.judgeEnv()).env));
  }

  private async second(): Promise<Judge | null> {
    if (this.secondImpl === undefined) this.secondImpl = makeSecondJudge((await this.judgeEnv()).env);
    return this.secondImpl;
  }

  async reloadJudge() {
    this.judgeEnvCache = null;
    this.judgeImpl = null;
    this.secondImpl = undefined;
  }

  private init() {
    if (this.ready) return;
    const sql = this.ctx.storage.sql;
    migrate(this.ctx.storage, SCOPE_MIGRATIONS);
    // Full-text search is optional (LIKE matching stands in), so it stays outside the migrations.
    try {
      sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(id UNINDEXED, title, body)`);
      this.fts = true;
    } catch {
      this.fts = false; // fall back to LIKE matching
    }
    this.ready = true;
  }

  private next(key: string): number {
    const sql = this.ctx.storage.sql;
    const row = sql.exec(`SELECT v FROM meta WHERE k = ?`, key).toArray()[0];
    const n = row ? Number(row.v) + 1 : 1;
    sql.exec(`INSERT OR REPLACE INTO meta VALUES (?, ?)`, key, String(n));
    return n;
  }

  async destroy() {
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }

  /**
   * Erase every memory in this scope: entries, versions, sources, links, recall receipts,
   * judgments, corroborations, unsure notes, conflicts and promotion reviews. One transaction.
   * Kept: the id counters (so an erased id is never reused) and a tombstone with the actor,
   * time and count, which activity, why, history and impact report in place of the content.
   */
  async erase(actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    const ids = (sql.exec(`SELECT id FROM entries`).toArray() as any[]).map((r) => r.id as string);
    const upTo = Number((sql.exec(`SELECT v FROM meta WHERE k = 'entry'`).toArray()[0] as any)?.v ?? 0);
    const at = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const t of ["entries", "entry_versions", "sources", "entry_sources", "entry_parents", "receipts", "reviews", "relations", "corroborations", "unsure", "conflicts"]) sql.exec(`DELETE FROM ${t}`);
      if (this.fts) sql.exec(`DELETE FROM entries_fts`);
      sql.exec(`INSERT INTO tombstones (at, actor, count, up_to) VALUES (?, ?, ?, ?)`, at, actor, ids.length, upTo);
    });
    return { ids, count: ids.length, at, actor };
  }

  /** Drop promotion reviews that came from erased memories: pending and rejected ones still hold the original text. */
  async dropReviewsFrom(refs: string[]) {
    this.init();
    if (!refs.length) return 0;
    const sql = this.ctx.storage.sql;
    let n = 0;
    for (const ref of refs) n += sql.exec(`DELETE FROM reviews WHERE from_ref = ? AND status != 'approved'`, ref).toArray().length;
    return n;
  }

  /** The tombstone covering an id that was erased from this scope, or null. */
  private erasedAs(id: string) {
    const n = Number(/-(\d+)$/.exec(String(id))?.[1]);
    if (!n) return null;
    if (this.ctx.storage.sql.exec(`SELECT 1 FROM entries WHERE id = ?`, id).toArray().length) return null;
    const t = this.ctx.storage.sql.exec(`SELECT at, actor, count FROM tombstones WHERE up_to >= ? ORDER BY n LIMIT 1`, n).toArray()[0] as any;
    return t ? { erased: true, at: t.at, actor: t.actor, count: t.count } : null;
  }

  // ---------- writes ----------

  async remember(prefix: string, input: RememberInput): Promise<Entry> {
    if (input.derivation && input.derivation !== "observed" && input.derivation !== "inferred" && input.derivation !== "stated") {
      throw new Error("Rejected: derivation must be observed, inferred, or stated");
    }
    return this.rememberInternal(prefix, input, false);
  }

  private async rememberInternal(prefix: string, input: RememberInput, promoted = false): Promise<Entry> {
    this.init();
    if (!input.origin?.session || !input.origin?.agent) throw new Error("Rejected: a memory needs an origin");
    if (!input.title?.trim() || !input.body?.trim()) throw new Error("Rejected: title and body are required");
    const sql = this.ctx.storage.sql;
    const parents = (input.parents ?? []).filter((p) => sql.exec(`SELECT 1 FROM entries WHERE id = ?`, p).toArray().length);
    const sources = input.sources ?? [];
    // No sources: stored, but capped at the lowest trust tier; `reviewed` is set only by decideReview.
    const trust: TrustTier = promoted ? "reviewed" : sources.length || parents.length ? "sourced" : "unverified";
    const kind = input.kind ?? "learning";

    // Judge the write against its nearest neighbours before storing it.
    const candidates = this.neighbours(`${input.title} ${input.body}`, kind, parents);
    const judgments = candidates.length ? await (await this.judge()).judge(this.asText({ title: input.title, body: input.body, sources: sources.map((s) => s.uri), kind }), candidates.map((c) => this.asText(c))) : [];
    const pairs = candidates.map((c, i) => ({ c, j: judgments[i] })).filter((p) => p.j);
    const best = (rel: string, f: (c: Entry) => boolean = () => true) =>
      pairs.filter((p) => p.j.relation === rel && this.clears(p.j, rel) && f(p.c)).sort((a, b) => b.j.confidence - a.j.confidence)[0];

    // 1. Duplicate of an active entry: fold this write in as corroboration instead of a new entry.
    const dup = best("duplicate", (c) => c.status === "active");
    if (dup) {
      // The merged write has no id of its own; its judgments are logged against the entry it joined.
      this.recordRelations(`merged:${dup.c.id}`, pairs, new Map([[dup.c.id, "merged"]]));
      const merged = await this.corroborate(dup.c.id, { ...input, parents }, trust, dup.j);
      const notes = await this.noteUnsure(dup.c.id, input, pairs.filter((p) => p.c.id !== dup.c.id));
      const echo = merged.corroborations?.at(-1)?.echo;
      return { ...merged, deduped: { into: dup.c.id, judge: dup.j.judge, confidence: dup.j.confidence, ...(echo ? { echo } : {}) }, unsure: notes };
    }

    const id = `${prefix}-${this.next("entry")}`;
    const now = Date.now();
    const o = input.origin;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO entries VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
        id, kind, input.title, input.body, trust, input.derivation ?? "observed",
        o.agent, o.session, o.supervisor, o.step ?? 0, now, now,
      );
      sql.exec(`INSERT INTO entry_versions VALUES (?, 1, 'active', ?, ?, 'remembered', ?)`, id, input.body, o.agent, now);
      for (const s of sources) {
        const sid = `${s.uri}@${s.hash ?? "unhashed"}`;
        sql.exec(`INSERT OR IGNORE INTO sources VALUES (?, ?, ?, ?)`, sid, s.uri, s.hash ?? null, s.kind ?? "file");
        sql.exec(`INSERT OR IGNORE INTO entry_sources VALUES (?, ?)`, id, sid);
      }
      for (const p of parents) sql.exec(`INSERT OR IGNORE INTO entry_parents VALUES (?, ?)`, id, p);
      if (this.fts) sql.exec(`INSERT INTO entries_fts (id, title, body) VALUES (?, ?, ?)`, id, input.title, input.body);
    });
    // Attestation: sign the entry with its origin and the exact source versions it cites.
    await this.resign(id);

    // 2. Contradiction with another session's memory: both become contested and go to review.
    const actions = new Map<string, string>();
    const clash = best("contradicts", (c) => c.origin.session !== o.session);
    if (clash) {
      this.openConflict(clash.c.id, id, this.reasonFor(clash.j, "contradicts"));
      actions.set(clash.c.id, "conflict");
    }
    // 3. Supersedes: the older entry steps aside, unless it carries more trust than this write.
    //    A lower-trust write cannot retire a higher-trust memory on its own; that goes to review.
    const supersedes = pairs
      .filter((p) => p.j.relation === "supersedes" && this.clears(p.j, "supersedes") && !actions.has(p.c.id) && p.c.status !== "contested")
      .sort((a, b) => b.j.confidence - a.j.confidence || TRUST_RANK[b.c.trust as TrustTier] - TRUST_RANK[a.c.trust as TrustTier]);
    for (const p of supersedes) {
      if (TRUST_RANK[trust] >= TRUST_RANK[p.c.trust as TrustTier]) {
        this.setStatus([p.c.id], "superseded", "judge", `superseded by ${id} (${p.j.judge}, ${p.j.confidence.toFixed(2)})`);
        actions.set(p.c.id, "superseded");
      } else if (!clash) {
        this.openConflict(p.c.id, id, `claims to supersede a ${p.c.trust} memory but is only ${trust} (${p.j.judge}, ${p.j.confidence.toFixed(2)})`);
        actions.set(p.c.id, "conflict");
        break;
      }
    }
    this.recordRelations(id, pairs, actions);
    const notes = await this.noteUnsure(id, input, pairs.filter((p) => !actions.has(p.c.id)));
    await this.signPending();
    return { ...this.get(id)!, unsure: notes };
  }

  // Unsure pairs: no action. Ask the second model, if one is configured, and record both readings
  // for the agent. A second model can be as confidently wrong as the first, so it never acts.
  private async noteUnsure(entry: string, input: RememberInput, pairs: { c: Entry; j: Judgment }[]): Promise<UnsureNote[]> {
    const unsure = pairs.filter((p) => isUnsure(p.j, this.env)).slice(0, 3);
    if (!unsure.length) return [];
    let seconds: (Judgment | null)[] = unsure.map(() => null);
    const second = await this.second();
    if (second) {
      const out = await second.judge(this.asText({ title: input.title, body: input.body, sources: (input.sources ?? []).map((s) => s.uri) }), unsure.map((p) => this.asText(p.c)));
      seconds = unsure.map((_, i) => (out[i] && !out[i].fallback ? out[i] : null)); // a failed second opinion is reported as none
    }
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    return unsure.map((p, i) => {
      const nid = `u-${this.next("unsure")}`;
      const s2 = seconds[i];
      sql.exec(`INSERT INTO unsure VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?)`,
        nid, entry, p.c.id, p.j.relation, p.j.confidence, p.j.judge, s2?.relation ?? null, s2?.confidence ?? null, s2?.judge ?? null, now);
      return {
        id: nid, entry, with: p.c.id, with_title: p.c.title,
        first: { relation: p.j.relation, confidence: p.j.confidence, judge: p.j.judge },
        second: s2 ? { relation: s2.relation, confidence: s2.confidence, judge: s2.judge } : null,
        status: "open" as const,
      };
    });
  }

  // The agent's decision on a pair, usually one the judge was unsure about. Applied with the same
  // rules as a confident judge: a contradiction opens a review, a supersede respects trust tiers,
  // a duplicate folds the newer memory into the older one as corroboration.
  // `session` is the acting agent's session. An agent changes the status of only its own session's
  // memories directly; for anyone else's, duplicate and supersedes are flagged for review instead
  // (decided by Jonathan, task #13): a conflict opens, only that memory goes to contested, and an
  // admin settles it through conflicts/:id. contradicts already opens a conflict for both.
  async relate(entry: string, other: string, relation: Relation, agent: string, note: string, session?: string) {
    this.init();
    if (!RELATIONS.includes(relation)) throw new Error(`relation must be one of ${RELATIONS.join(", ")}`);
    if (entry === other) throw new Error("a memory can't relate to itself");
    const a = this.get(entry);
    const b = this.get(other);
    if (!a || !b) throw new Error("both memories must exist in this scope");
    const by = `agent:${agent}`;
    const why = `${agent} judged ${relation}${note ? `: ${note}` : ""}`;
    const own = (e: Entry) => !session || e.origin.session === session;
    let action = "logged";
    if (relation === "contradicts") {
      this.openConflict(other, entry, why);
      action = "conflict";
    } else if (relation === "supersedes" && !own(b)) {
      // Retiring another agent's memory: flag it, don't retire it.
      this.openConflict(other, entry, `${agent} asks to retire this memory, which another session wrote, as superseded by ${entry} (${why})`, [other]);
      action = "flagged";
    } else if (relation === "duplicate" && !own(a)) {
      // Merging away another agent's memory would retract it: flag it instead.
      this.openConflict(entry, other, `${agent} asks to retract this memory, which another session wrote, as a duplicate of ${other} (${why})`, [entry]);
      action = "flagged";
    } else if (relation === "supersedes") {
      if (TRUST_RANK[a.trust] >= TRUST_RANK[b.trust]) {
        this.setStatus([other], "superseded", by, `superseded by ${entry} (${why})`);
        action = "superseded";
      } else {
        this.openConflict(other, entry, `claims to supersede a ${b.trust} memory but is only ${a.trust} (${why})`);
        action = "conflict";
      }
    } else if (relation === "duplicate") {
      // Its lineage comes with it: its own parents, and those of the corroborations that counted for it.
      const parents = [...new Set([...a.parents, ...(a.corroborations ?? []).filter((c) => !c.echo).flatMap((c) => c.parents)])];
      await this.corroborate(other, { title: a.title, body: a.body, sources: a.sources.map((s) => ({ uri: s.uri, hash: s.hash ?? undefined, kind: s.kind })), parents, origin: a.origin, kind: a.kind } as RememberInput,
        a.trust, { relation, confidence: 1, probabilities: {} as Judgment["probabilities"], judge: by, ms: 0 }, a.created_at);
      this.setStatus([entry], "retracted", by, `merged into ${other} as a duplicate (${why})`);
      action = "merged";
    }
    const sql = this.ctx.storage.sql;
    sql.exec(`INSERT INTO relations (a, b, relation, confidence, judge, fallback, ms, action, at) VALUES (?, ?, ?, 1, ?, NULL, 0, ?, ?)`, entry, other, relation, by, action, Date.now());
    sql.exec(`UPDATE unsure SET status = 'decided', decided_by = ?, decision = ? WHERE status = 'open' AND ((entry = ? AND other = ?) OR (entry = ? AND other = ?))`, by, relation, entry, other, other, entry);
    await this.signPending();
    return { action, entry: this.get(entry), other: this.get(other) };
  }

  private unsureFor(id: string): UnsureNote[] {
    return (this.ctx.storage.sql.exec(`SELECT * FROM unsure WHERE status = 'open' AND (entry = ? OR other = ?) ORDER BY at`, id, id).toArray() as any[]).map((u) => ({
      id: u.id, entry: u.entry, with: u.other,
      first: { relation: u.first_rel, confidence: u.first_conf, judge: u.first_judge },
      second: u.second_rel ? { relation: u.second_rel, confidence: u.second_conf, judge: u.second_judge } : null,
      status: u.status, decision: u.decision,
    }));
  }

  // Bars come from the judge that actually produced the judgment, so a model call that fell
  // back to the heuristic is held to the heuristic's bars.
  private clears(j: Judgment, rel: string) {
    return j.confidence >= (thresholdsFor(j.judge, this.env)[rel as keyof Thresholds] ?? 1);
  }

  async judgeConfig() {
    const { profile, env } = await this.judgeEnv();
    const judge = (await this.judge()).name;
    const second = (await this.second())?.name ?? null;
    const { requested, warning } = resolveJudge(env);
    const profiles = judgeProfiles(this.env as unknown as ProfileEnv);
    return {
      judge, requested, warning, profile, profiles: ["default", ...Object.keys(profiles.profiles)], ...(profiles.warning ? { profilesWarning: profiles.warning } : {}),
      // Where memory text goes when each judge runs: none (stays in the Worker), cloudflare
      // (Workers AI), or external with the host it is sent to.
      egress: { judge: egressOf(judge, env.TRUST_JUDGE_URL), ...(second ? { second: egressOf(second, env.TRUST_JUDGE_SECOND_URL) } : {}) },
      thresholds: thresholdsFor(judge, this.env), fallbackThresholds: thresholdsFor("heuristic"), unsureBelow: unsureBelow(this.env, judge), fallbackUnsureBelow: unsureBelow(this.env, "heuristic"), second,
    };
  }

  // Nearest neighbours of a new write: same kind, still live, not its own parents.
  private neighbours(text: string, kind: string, parents: string[]): Entry[] {
    const sql = this.ctx.storage.sql;
    const terms = [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2))].slice(0, 40);
    let ids: string[] = [];
    if (terms.length && this.fts) {
      try {
        ids = sql
          .exec(`SELECT id FROM entries_fts WHERE entries_fts MATCH ? ORDER BY bm25(entries_fts) LIMIT 25`, terms.map((t) => `"${t}"`).join(" OR "))
          .toArray()
          .map((r: any) => r.id as string);
      } catch {
        ids = [];
      }
    }
    if (!ids.length) {
      ids = (sql.exec(`SELECT id, title, body FROM entries`).toArray() as any[])
        .map((r) => ({ id: r.id as string, n: terms.filter((t) => `${r.title} ${r.body}`.toLowerCase().includes(t)).length }))
        .filter((r) => r.n > 0)
        .sort((a, b) => b.n - a.n)
        .map((r) => r.id);
    }
    return ids
      .map((id) => this.get(id)!)
      .filter((e) => e && e.kind === kind && ["active", "stale", "contested"].includes(e.status) && !parents.includes(e.id))
      .slice(0, NEIGHBOURS);
  }

  private asText(e: { title: string; body: string; sources?: (SourceRef | string)[]; kind?: string }): MemoryText {
    return { title: e.title, body: e.body, sources: (e.sources ?? []).map((s) => (typeof s === "string" ? s : s.uri)), kind: e.kind };
  }

  private reasonFor(j: Judgment, rel: string) {
    return `${j.judge} judged ${rel} (${j.confidence.toFixed(2)})${j.fallback ? `; ${j.fallback}` : ""}`;
  }

  private recordRelations(a: string, pairs: { c: Entry; j: Judgment }[], actions: Map<string, string>) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    for (const { c, j } of pairs)
      sql.exec(`INSERT INTO relations (a, b, relation, confidence, judge, fallback, ms, action, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a, c.id, j.relation, j.confidence, j.judge, j.fallback ?? null, j.ms, actions.get(c.id) ?? null, now);
  }

  // A duplicate write becomes corroboration: its origin, sources and parents join the existing
  // entry, which keeps one body and gains independent support. The write is never silently dropped.
  // Its sources are linked to the entry. Its parents stay on the corroboration, and lend trust only
  // while they stand (see standingTrust). If its session had recalled the entry before writing
  // (`written`), the write is an echo of what Trust told it: recorded, but not a witness, and its
  // parents lend nothing. A source the entry didn't have is evidence whoever brings it, so it counts.
  private async corroborate(id: string, input: RememberInput, trust: TrustTier, j: Judgment, written = Date.now()): Promise<Entry> {
    const sql = this.ctx.storage.sql;
    const e = this.get(id)!;
    const o = input.origin;
    const now = Date.now();
    const sources = input.sources ?? [];
    const parents = input.parents ?? [];
    const echo = sql.exec(`SELECT 1 FROM receipts WHERE entry = ? AND session = ? AND at <= ? LIMIT 1`, id, o.session, written).toArray().length > 0;
    this.ctx.storage.transactionSync(() => {
      // The sources this write links that the entry didn't have yet: a rollback of this session
      // unlinks exactly these (unless another standing corroboration cites them too).
      const added: string[] = [];
      for (const s of sources) {
        const sid = `${s.uri}@${s.hash ?? "unhashed"}`;
        sql.exec(`INSERT OR IGNORE INTO sources VALUES (?, ?, ?, ?)`, sid, s.uri, s.hash ?? null, s.kind ?? "file");
        if (!sql.exec(`SELECT 1 FROM entry_sources WHERE entry = ? AND source = ?`, id, sid).toArray().length) added.push(sid);
        sql.exec(`INSERT OR IGNORE INTO entry_sources VALUES (?, ?)`, id, sid);
      }
      sql.exec(`INSERT INTO corroborations (entry, agent, session, supervisor, step, sources, judge, confidence, at, trust, added_sources, parents, echo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, o.agent, o.session, o.supervisor, o.step ?? 0, JSON.stringify(sources), j.judge, j.confidence, now, trust, JSON.stringify(added), JSON.stringify(parents), echo ? 1 : 0);
      // A corroboration only ever raises trust. `reviewed` comes with a write a person approved.
      const earned = trust === "reviewed" ? trust : this.standingTrust(id, e.trust);
      const newTrust = TRUST_RANK[earned] > TRUST_RANK[e.trust] ? earned : e.trust;
      const v = e.version + 1;
      sql.exec(`UPDATE entries SET version = ?, trust = ?, updated_at = ? WHERE id = ?`, v, newTrust, echo && !added.length ? e.updated_at : now, id); // an echo doesn't make it fresher
      sql.exec(`INSERT INTO entry_versions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, v, e.status, e.body, o.agent,
        `${echo ? "echoed" : "corroborated"} by ${o.agent} (${o.session}, step ${o.step ?? 0}): "${input.title}" (${j.judge}, ${j.confidence.toFixed(2)})${echo ? "; that session had already recalled it, so it isn't counted" : ""}`, now);
    });
    await this.resign(id);
    return this.get(id)!;
  }

  /**
   * The trust an entry has from what stands behind it now. `reviewed` stays: only a person's review
   * grants it. Otherwise `sourced` if it has a source, a parent of its own, or a counted
   * corroboration with a parent that still stands; else `unverified`. A parent derived from the
   * entry itself can't hold it up. Corroborations from before parents were recorded (NULL) keep
   * the trust they gave, because nothing says what it rested on.
   */
  private standingTrust(id: string, current: TrustTier): TrustTier {
    if (current === "reviewed") return current;
    const sql = this.ctx.storage.sql;
    const any = (q: string, ...args: unknown[]) => sql.exec(q, ...args).toArray().length > 0;
    if (any(`SELECT 1 FROM entry_sources WHERE entry = ? LIMIT 1`, id) || any(`SELECT 1 FROM entry_parents WHERE entry = ? LIMIT 1`, id)) return "sourced";
    const counted = sql.exec(`SELECT trust, parents FROM corroborations WHERE entry = ? AND withdrawn_at IS NULL AND IFNULL(echo, 0) = 0`, id).toArray() as { trust: TrustTier | null; parents: string | null }[];
    if (counted.some((c) => c.parents === null && (c.trust === "sourced" || c.trust === "reviewed"))) return "sourced";
    const parents = counted.flatMap((c) => JSON.parse(c.parents ?? "[]") as string[]);
    if (!parents.length) return "unverified";
    const own = new Set(this.descendants([id]));
    const stands = (p: string) => {
      const status = (sql.exec(`SELECT status FROM entries WHERE id = ?`, p).toArray()[0] as any)?.status as Status | undefined;
      return !!status && !FALLEN.includes(status);
    };
    return parents.some((p) => !own.has(p) && stands(p)) ? "sourced" : "unverified";
  }

  // These memories fell, or came back: work out again the trust of every entry a corroboration
  // derived from them supports. Its status doesn't change, because the entry was written without
  // them; only what they lent it does.
  private retrust(parents: string[], actor: string, note: string, now: number): Retrusted[] {
    const sql = this.ctx.storage.sql;
    const out: Retrusted[] = [];
    const held = sql.exec(
      `SELECT DISTINCT c.entry AS id FROM corroborations c, json_each(c.parents) p WHERE c.withdrawn_at IS NULL AND IFNULL(c.echo, 0) = 0 AND p.value IN (SELECT value FROM json_each(?))`,
      JSON.stringify(parents),
    ).toArray() as { id: string }[];
    for (const { id } of held) {
      const e = sql.exec(`SELECT version, status, body, trust FROM entries WHERE id = ?`, id).toArray()[0] as any;
      if (!e) continue;
      const trust = this.standingTrust(id, e.trust);
      if (trust === e.trust) continue;
      const v = Number(e.version) + 1;
      sql.exec(`UPDATE entries SET trust = ?, version = ?, updated_at = ? WHERE id = ?`, trust, v, now, id);
      sql.exec(`INSERT INTO entry_versions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, v, e.status, e.body, actor, `trust ${e.trust} -> ${trust}: a parent of its corroboration changed (${note})`, now);
      this.unsigned.add(id);
      out.push({ entry: id, trust: { from: e.trust, to: trust } });
    }
    return out;
  }

  // Judge a pair or a batch without storing anything (used by the eval harness).
  async judgeOnly(newer: MemoryText, older: MemoryText[]) {
    return (await this.judge()).judge(newer, older);
  }

  /** Judge decisions, oldest first, one page at a time: `after` is the last `n` already seen. */
  async relations(after = 0, limit = PAGE_MAX) {
    this.init();
    return pageOf(this.ctx.storage.sql.exec(`SELECT * FROM relations WHERE n > ? ORDER BY n LIMIT ?`, after, limit + 1).toArray() as any[], limit, (r) => String(r.n));
  }

  // ---------- attestation ----------

  // The signed form covers what a reader relies on: content, origin, sources, lineage, and the
  // memory's kind, status and trust, so a signature stops matching if any of them is changed.
  // A corroboration's parents and echo mark are signed when it has them, so signatures made before
  // they were recorded still match.
  private canonical(e: Entry) {
    return JSON.stringify({
      id: e.id, kind: e.kind, title: e.title, body: e.body, status: e.status, trust: e.trust, origin: e.origin, derivation: e.derivation,
      sources: e.sources.map((s) => ({ uri: s.uri, hash: s.hash ?? null })), parents: e.parents,
      ...(e.corroborations?.length ? { corroborations: e.corroborations.map((c) => ({ agent: c.agent, session: c.session, step: c.step, at: c.at, ...(c.parents.length ? { parents: c.parents } : {}), ...(c.echo ? { echo: true } : {}) })) } : {}),
    });
  }

  /** This scope's space: Scopes are reached by the name "<space>:<scope>". */
  private get space() {
    return (this.ctx.id.name ?? "").split(":")[0];
  }

  /**
   * The keys to sign and verify with. A space with a keyring uses only its own keys. One without
   * uses the server key, until its first write (`create`) gives it a keyring when TRUST_KEK is set;
   * reads never create one.
   */
  private async keys(create: boolean): Promise<Keys> {
    if (this.keyCache) return this.keyCache;
    let ring: WrappedKey[] = [];
    if (this.space) {
      const reg = registryStub(this.env, this.space) as any;
      ring = create ? await reg.ensureKeyring("first-write") : await reg.keyring();
    }
    if (ring.length) {
      const all = await keks(this.env);
      const out: Keys = { current: null, byKid: new Map(), revoked: new Set(), source: "keyring" };
      for (const k of ring) {
        if (k.state === "revoked") { out.revoked.add(k.kid); continue; }
        const raw = await unwrap(all, this.space, k);
        if (!raw) continue; // wrapped under a master key this server doesn't hold
        const sk = { kid: k.kid, state: k.state, key: await hmacKey(raw) };
        out.byKid.set(k.kid, sk);
        if (k.state === "current") out.current = sk;
      }
      if (!out.current) out.missing = all.length ? "the space's current signing key can't be unwrapped with the master key held here (TRUST_KEK)" : KEK_MISSING;
      else this.keyCache = out;
      return out;
    }
    const out: Keys = { current: null, byKid: new Map(), revoked: new Set(), source: "server", missing: NO_KEY };
    for (const [key, state] of [[this.env.TRUST_SIGNING_KEY, "current"], [this.env.TRUST_SIGNING_KEY_PREVIOUS, "previous"]] as const) {
      if (!key) continue;
      const sk = { kid: await keyId(key), state, key: await hmacKey(key) } as SigningKey;
      if (!out.byKid.has(sk.kid)) out.byKid.set(sk.kid, sk);
      if (state === "current") { out.current = sk; out.missing = undefined; }
    }
    return out;
  }

  /** Forget the unwrapped keys, so the next sign or verify reads the keyring again (after a rotation). */
  async reloadKeys() {
    this.keyCache = null;
  }

  /** Which keys this scope uses, for the operator: kids and states, never key material. */
  async signingKeys() {
    this.init();
    const k = await this.keys(false);
    return { source: k.source, current: k.current?.kid ?? null, verifies: [...k.byKid.keys()], revoked: [...k.revoked], ...(k.missing ? { reason: k.missing } : {}) };
  }

  /** `<key id>:<hex HMAC-SHA256>` with the current key, or null when there is none. */
  private async sign(e: Entry) {
    const { current } = await this.keys(true);
    if (!current) return null;
    return `${current.kid}:${await hmacHex(current.key, this.canonical(e))}`;
  }

  /** Sign an entry as it is now stored. */
  private async resign(id: string) {
    const e = this.get(id);
    if (e) this.ctx.storage.sql.exec(`UPDATE entries SET signature = ? WHERE id = ?`, await this.sign(e), id);
    this.unsigned.delete(id);
  }

  /** Re-sign every entry whose status changed since it was signed. */
  private async signPending() {
    for (const id of [...this.unsigned]) await this.resign(id);
  }

  /**
   * Check an entry's signature. `code` says why it isn't valid, for code that acts on it:
   * no_key (no key to check with), unsigned, legacy (signed before key ids), revoked_key (signed
   * with a key the space revoked), unknown_key (signed with a key this space doesn't hold: lost,
   * or rotated out), or tampered (the key is held but the memory changed after it was signed).
   */
  private async check(e: Entry) {
    const signature = e.signature ?? null;
    const keys = await this.keys(false);
    if (!keys.byKid.size && !keys.revoked.size) return { valid: false, code: "no_key", reason: keys.missing ?? NO_KEY, signature };
    const [kid, sig] = (e.signature ?? "").split(":");
    if (!sig) {
      return e.signature
        ? { valid: false, code: "legacy", reason: "signed before signatures carried a key id; it is re-signed on its next change", signature }
        : { valid: false, code: "unsigned", reason: "not signed", signature };
    }
    if (keys.revoked.has(kid)) {
      return { valid: false, code: "revoked_key", kid, signature, reason: `signed with a key this space revoked (${kid}). An operator can re-sign the space to vouch for it.` };
    }
    const k = keys.byKid.get(kid);
    if (!k) {
      return {
        valid: false, code: "unknown_key", kid, signature,
        reason: `signed with a key this server doesn't hold (${kid}): it was lost or rotated out. An operator can re-sign the space to recover.`,
      };
    }
    if ((await hmacHex(k.key, this.canonical(e))) === sig) return { valid: true, code: k.state === "current" ? "current" : "previous", kid, signature };
    return { valid: false, code: "tampered", kid, signature, reason: "the memory changed after it was signed" };
  }

  async verify(id: string) {
    this.init();
    const e = this.get(id);
    if (!e) return { id, valid: false, code: "unknown_entry", reason: "unknown entry" };
    const { code, ...r } = await this.check(e);
    // A valid signature's code only says which held key made it; keep the answer as it was.
    return { id, ...r, ...(r.valid ? {} : { code }) };
  }

  /**
   * Re-sign this scope's memories under the current key, after a rotation or a lost key (operator only).
   * - Signed with a previous key (the space's, or the server key before keyrings): re-signed, so
   *   that key can then be dropped.
   * - Signed with an unknown or revoked key, before key ids, or not at all: re-signed only with `acceptUnverified`,
   *   because nothing can show they weren't changed meanwhile. Each one's history records who vouched
   *   for it and why.
   * - Tampered (changed after a held key signed it): never re-signed, only listed for review.
   */
  async resignAll(actor: string, acceptUnverified: boolean) {
    this.init();
    const sql = this.ctx.storage.sql;
    const keys = await this.keys(true);
    if (!keys.current) throw new Error(keys.missing ?? NO_KEY);
    const ids = (sql.exec(`SELECT id FROM entries ORDER BY rowid`).toArray() as any[]).map((r) => r.id as string);
    const out = { resigned: [] as string[], vouched: [] as string[], skipped: [] as { id: string; code: string }[], tampered: [] as string[], current: 0 };
    for (const id of ids) {
      const e = this.get(id);
      if (!e) continue;
      const { code } = await this.check(e);
      if (code === "current") { out.current++; continue; }
      if (code === "tampered") { out.tampered.push(id); continue; }
      if (code === "previous") { await this.resign(id); out.resigned.push(id); continue; }
      if (!acceptUnverified) { out.skipped.push({ id, code }); continue; }
      // Vouching for a memory nothing can verify is a new attestation: record it as a version.
      const row = sql.exec(`SELECT version, status, body FROM entries WHERE id = ?`, id).toArray()[0] as any;
      const v = Number(row.version) + 1;
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        sql.exec(`UPDATE entries SET version = ?, updated_at = ? WHERE id = ?`, v, now, id);
        sql.exec(`INSERT INTO entry_versions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, v, row.status, row.body, actor, `re-signed under the current key by ${actor}: its signature could not be checked (${code})`, now);
      });
      await this.resign(id);
      out.vouched.push(id);
    }
    return out;
  }

  // ---------- conflicts ----------
  // Opened by the judge on a write: both entries become contested and wait for review.
  // A conflict between a and b (b is null for a request about one memory). `contest` says which
  // memories go to contested: both by default; a flag for review contests only the one it's about.
  private openConflict(a: string, b: string | null, reason: string, contest: string[] = b ? [a, b] : [a]) {
    const cid = `x-${this.next("conflict")}`;
    this.ctx.storage.sql.exec(`INSERT INTO conflicts VALUES (?, ?, ?, ?, 'open', NULL, NULL, ?)`, cid, a, b, reason, Date.now());
    this.setStatus(contest, "contested", "conflict-check", `conflict ${cid}: ${reason}`);
    return cid;
  }

  async resolveConflict(cid: string, decision: "keep_a" | "keep_b" | "keep_both" | "retract_both", reviewer: string, note = "") {
    this.init();
    const sql = this.ctx.storage.sql;
    const c = sql.exec(`SELECT * FROM conflicts WHERE id = ?`, cid).toArray()[0] as any;
    if (!c) throw new Error("Unknown conflict");
    if (c.status !== "open") throw new Error("Conflict already resolved");
    // A request about one memory (b is null): keep_a or keep_both keeps it, retract_both retracts it.
    if (!c.b && decision === "keep_b") throw new Error("This conflict is about one memory: keep_a keeps it, retract_both retracts it.");
    const pair = [c.a, c.b].filter(Boolean) as string[];
    const keep = decision === "keep_a" ? [c.a] : decision === "keep_b" ? [c.b] : decision === "keep_both" ? pair : [];
    const drop = pair.filter((x) => !keep.includes(x));
    const why = `conflict ${cid} resolved by ${reviewer}: ${decision}${note ? ` (${note})` : ""}`;
    // Kept memories that the conflict contested go back to active; one it didn't contest (the other
    // side of a flag for review) keeps whatever status it has.
    const contested = keep.filter((x) => (this.ctx.storage.sql.exec(`SELECT status FROM entries WHERE id = ?`, x).toArray()[0] as any)?.status === "contested");
    this.setStatus(contested, "active", reviewer, why);
    this.setStatus(drop, "retracted", reviewer, why);
    sql.exec(`UPDATE conflicts SET status = 'resolved', resolution = ?, reviewer = ? WHERE id = ?`, decision, reviewer, cid);
    await this.signPending();
    return { conflict: cid, decision, kept: keep, retracted: drop };
  }

  /** Conflicts, oldest first, one page at a time: `after` is the previous page's `next`. */
  async conflicts(after: string | null = null, limit = PAGE_MAX) {
    this.init();
    return this.byTime("conflicts", after, limit);
  }

  // One page of a table keyed by (at, id), oldest first. The cursor is "<at>:<id>" of the last row.
  private byTime(table: "conflicts" | "reviews", after: string | null, limit: number) {
    const [at, id] = splitCursor(after);
    const rows = this.ctx.storage.sql.exec(`SELECT * FROM ${table} WHERE at > ? OR (at = ? AND id > ?) ORDER BY at, id LIMIT ?`, at, at, id, limit + 1).toArray() as any[];
    return pageOf(rows, limit, (r) => `${r.at}:${r.id}`);
  }

  // Rows of a table newest first with at < before: the newest `limit`, plus every further row with
  // the same time as the last of them, so a page boundary never splits rows written in the same
  // millisecond (a rollback stamps all its versions with one time).
  private newest(table: string, where: string, before: number, limit: number) {
    const w = where ? `${where} AND` : "";
    return this.ctx.storage.sql
      .exec(`SELECT * FROM ${table} WHERE ${w} at < ?1 AND at >= IFNULL((SELECT at FROM ${table} WHERE ${w} at < ?1 ORDER BY at DESC LIMIT 1 OFFSET ?2), 0) ORDER BY at DESC`, before, limit - 1)
      .toArray() as any[];
  }

  // ---------- staleness ----------
  // A cited source moved past the version the agent saw: flag what it taught, transitively.
  async sourceChanged(uri: string, newHash: string, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    const direct = sql
      .exec(`SELECT DISTINCT es.entry AS id FROM entry_sources es JOIN sources s ON s.id = es.source WHERE s.uri = ? AND IFNULL(s.hash, '') != ?`, uri, newHash)
      .toArray()
      .map((r: any) => r.id as string);
    const affected = this.descendants(direct).filter((id) => {
      const st = (sql.exec(`SELECT status FROM entries WHERE id = ?`, id).toArray()[0] as any)?.status;
      return st === "active" || st === "contested";
    });
    const changed = this.setStatus(affected, "stale", actor, `source changed: ${uri} is now ${newHash}`);
    await this.signPending();
    return { source: uri, newHash, direct, flagged: changed, recalledBy: this.sessionsThatRecalled(changed) };
  }

  // Re-verify after a person or agent checks the memory against the new source version.
  async reverify(id: string, actor: string, sources: SourceRef[] = []) {
    this.init();
    const sql = this.ctx.storage.sql;
    // The Worker checks this first and answers 404 or 409; this guard keeps any other caller from
    // bringing back a quarantined, retracted or superseded memory, or touching an unknown id.
    const current = this.get(id);
    if (!current) throw new Error("Unknown entry");
    if (current.status !== "stale") throw new Error(`Only a stale memory can be re-verified; this one is ${current.status}.`);
    for (const s of sources) {
      const sid = `${s.uri}@${s.hash ?? "unhashed"}`;
      sql.exec(`INSERT OR IGNORE INTO sources VALUES (?, ?, ?, ?)`, sid, s.uri, s.hash ?? null, s.kind ?? "file");
      sql.exec(`DELETE FROM entry_sources WHERE entry = ? AND source IN (SELECT id FROM sources WHERE uri = ?)`, id, s.uri);
      sql.exec(`INSERT OR IGNORE INTO entry_sources VALUES (?, ?)`, id, sid);
    }
    const changed = this.setStatus([id], "active", actor, "re-verified against current sources");
    await this.resign(id);
    return { id, reverified: changed.length > 0, entry: this.get(id) };
  }

  // ---------- export ----------
  // OKF-style bundle: one Markdown file per entry with YAML front matter, plus log.md.
  // One page of memories at a time: `after` is the previous page's `next`. log.md holds the
  // versions of this page's memories, and index.md lists them.
  async exportBundle(scopeLabel: string, after: string | null = null, limit = PAGE_MAX) {
    this.init();
    const sql = this.ctx.storage.sql;
    const y = (v: unknown) => JSON.stringify(v ?? null);
    const files: { path: string; content: string }[] = [];
    const { items: page, next } = this.entryPage(after, limit);
    for (const r of page) {
      const e = this.get(r.id)!;
      const sig = (e.signature ?? "").split(":");
      const fm = [
        "---",
        `type: ${y(e.kind)}`,
        `id: ${e.id}`,
        `title: ${y(e.title)}`,
        `status: ${e.status}`,
        `trust: ${e.trust}`,
        `provenance:`,
        `  derivation: ${e.derivation}`,
        `  agent: ${y(e.origin.agent)}`,
        `  session: ${e.origin.session}`,
        `  step: ${e.origin.step}`,
        `  supervisor: ${y(e.origin.supervisor)}`,
        `  sources:`,
        ...e.sources.map((s) => `    - { uri: ${y(s.uri)}, hash: ${y(s.hash)}, kind: ${y(s.kind)} }`),
        `  parents: ${y(e.parents)}`,
        `lifecycle:`,
        `  version: ${e.version}`,
        `  created: ${new Date(e.created_at).toISOString()}`,
        `  updated: ${new Date(e.updated_at).toISOString()}`,
        `attestation:`,
        `  alg: HMAC-SHA256`,
        `  kid: ${y(sig[1] ? sig[0] : null)}`,
        `  signature: ${y(sig[1] ?? null)}`,
        "---",
        "",
        e.body,
        "",
      ].join("\n");
      files.push({ path: `entries/${e.id}.md`, content: fm });
    }
    const log = (sql.exec(`SELECT * FROM entry_versions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY at, id, version`, JSON.stringify(page.map((r) => r.id))).toArray() as any[])
      .map((v) => `- ${new Date(v.at).toISOString()} ${v.id} v${v.version} ${v.status}: ${v.note} (${v.actor})`)
      .join("\n");
    files.push({ path: "log.md", content: `# ${scopeLabel} memory log\n\n${log}\n` });
    files.push({ path: "index.md", content: `---\ntype: index\ntitle: ${y(scopeLabel)}\n---\n\n${files.filter((f) => f.path.startsWith("entries/")).map((f) => `- [${f.path}](${f.path})`).join("\n")}\n` });
    return { format: "okf-style bundle (OKF v0.2 fields where they map)", files, next };
  }

  // A page of memory ids, oldest first, keyed by (created_at, id): the cursor is "<created_at>:<id>".
  private entryPage(after: string | null, limit: number) {
    const [at, id] = splitCursor(after);
    const rows = this.ctx.storage.sql
      .exec(`SELECT id, created_at FROM entries WHERE created_at > ? OR (created_at = ? AND id > ?) ORDER BY created_at, id LIMIT ?`, at, at, id, limit + 1)
      .toArray() as any[];
    return pageOf(rows, limit, (r) => `${r.created_at}:${r.id}`);
  }

  /**
   * One page of the JSON provenance export, oldest first. `after` is the cursor from the previous
   * page (null for the first). Each memory carries every version (status, note, actor, time), its
   * sources and parents, and every recall of it: which session, at which step and rank, and when.
   */
  async exportPage(after: string | null, limit: number) {
    this.init();
    const sql = this.ctx.storage.sql;
    const { items: page, next } = this.entryPage(after, limit);
    const entries = page.map((r) => ({
      ...this.get(r.id)!,
      versions: sql.exec(`SELECT version, status, body, actor, note, at FROM entry_versions WHERE id = ? ORDER BY version`, r.id).toArray(),
      recalls: sql.exec(`SELECT session, step, rank, version, at FROM receipts WHERE entry = ? ORDER BY n`, r.id).toArray(),
    }));
    return { entries, next };
  }

  // Every status change goes through here, so the trust a memory lent through a corroboration
  // follows it whichever way it falls. `retrusted` collects the entries whose trust that changed.
  private setStatus(ids: string[], status: Status, actor: string, note: string, retrusted: Retrusted[] = []) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const changed: string[] = [];
    const lending: string[] = []; // went from standing to fallen, or back
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        const e = sql.exec(`SELECT version, status, body FROM entries WHERE id = ?`, id).toArray()[0] as any;
        if (!e || e.status === status) continue;
        const v = Number(e.version) + 1;
        sql.exec(`UPDATE entries SET status = ?, version = ?, updated_at = ? WHERE id = ?`, status, v, now, id);
        sql.exec(`INSERT INTO entry_versions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, v, status, e.body, actor, note, now);
        changed.push(id);
        this.unsigned.add(id);
        if (FALLEN.includes(status) !== FALLEN.includes(e.status)) lending.push(id);
      }
      if (lending.length) retrusted.push(...this.retrust(lending, actor, note, now));
    });
    return changed;
  }

  // An agent retracts its own session's memories directly. Asking to retract another session's
  // memory opens a conflict on it alone (it goes to contested, stays recallable and ranked lower)
  // for an admin to settle: keep_a keeps it, retract_both retracts it. Without `session` (no agent
  // behind the call) it retracts directly.
  async retract(id: string, actor: string, reason: string, session?: string) {
    this.init();
    const e = this.get(id);
    if (!e) throw new Error("Unknown entry");
    if (session && e.origin.session !== session) {
      const conflict = this.openConflict(id, null, `${actor} asks to retract this memory, which another session wrote: ${reason}`, [id]);
      await this.signPending();
      return { retracted: [] as string[], flagged: { entry: id, conflict } };
    }
    const changed = this.setStatus([id], "retracted", actor, reason);
    await this.signPending();
    return { retracted: changed };
  }

  // Everything derived from these entries, transitively.
  private descendants(ids: string[]): string[] {
    const sql = this.ctx.storage.sql;
    const seen = new Set(ids);
    const queue = [...ids];
    while (queue.length) {
      const id = queue.shift()!;
      for (const r of sql.exec(`SELECT entry FROM entry_parents WHERE parent = ?`, id).toArray() as any[]) {
        if (!seen.has(r.entry)) {
          seen.add(r.entry);
          queue.push(r.entry);
        }
      }
    }
    return [...seen];
  }

  private sessionsThatRecalled(ids: string[]) {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    return this.ctx.storage.sql
      .exec(`SELECT entry, session, MIN(step) AS step, MIN(at) AS first_at, COUNT(*) AS times FROM receipts WHERE entry IN (${marks}) GROUP BY entry, session`, ...ids)
      .toArray() as any[];
  }

  // Remove by source: quarantine everything that cites it, plus everything derived from that. A
  // memory that only drew trust from one of those, through a corroboration, loses that trust.
  async removeBySource(uri: string, actor: string) {
    this.init();
    const sql = this.ctx.storage.sql;
    const direct = sql
      .exec(`SELECT DISTINCT es.entry AS id FROM entry_sources es JOIN sources s ON s.id = es.source WHERE s.uri = ?`, uri)
      .toArray()
      .map((r: any) => r.id as string);
    const affected = this.descendants(direct);
    const retrusted: Retrusted[] = [];
    const changed = this.setStatus(affected, "quarantined", actor, `source removed: ${uri}`, retrusted);
    await this.signPending();
    return { source: uri, direct, affected, quarantined: changed, retrusted, recalledBy: this.sessionsThatRecalled(affected) };
  }

  // Roll back a session: quarantine what it wrote, plus anything derived from it.
  async rollbackSession(session: string, actor: string) {
    this.init();
    const written = this.ctx.storage.sql.exec(`SELECT id FROM entries WHERE origin_session = ?`, session).toArray().map((r: any) => r.id as string);
    const affected = this.descendants(written);
    // Its corroborations first, so a memory they lifted is reported once, as withdrawn.
    const withdrawn = this.withdrawCorroborations(session, actor);
    const retrusted: Retrusted[] = [];
    const changed = this.setStatus(affected, "quarantined", actor, `session rolled back: ${session}`, retrusted);
    await this.signPending();
    return { session, written, affected, quarantined: changed, withdrawn, retrusted, recalledBy: this.sessionsThatRecalled(affected) };
  }

  /**
   * A rolled-back session's corroborations stop counting: each is marked withdrawn (kept for the
   * record), the sources it added are unlinked unless a standing corroboration also cites them, and
   * the entry's trust is worked out again from what is left. Each touched entry gets a version and
   * is re-signed. `reviewed` stays: only a person's review grants it, never a corroboration.
   * Corroborations recorded before added sources were tracked keep their sources (it can't be told
   * which were the original write's); they still stop counting toward trust.
   */
  private withdrawCorroborations(session: string, actor: string) {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec(`SELECT * FROM corroborations WHERE session = ? AND withdrawn_at IS NULL`, session).toArray() as any[];
    const now = Date.now();
    const out: { entry: string; trust: { from: string; to: string }; unlinked: string[] }[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const n of [...new Set(rows.map((r) => r.n as number))]) sql.exec(`UPDATE corroborations SET withdrawn_at = ?, withdrawn_by = ? WHERE n = ?`, now, actor, n);
      for (const entry of [...new Set(rows.map((r) => r.entry as string))]) {
        const e = sql.exec(`SELECT version, status, body, trust FROM entries WHERE id = ?`, entry).toArray()[0] as any;
        if (!e) continue;
        const standing = sql.exec(`SELECT sources FROM corroborations WHERE entry = ? AND withdrawn_at IS NULL`, entry).toArray() as any[];
        const stillCited = new Set(standing.flatMap((c) => (JSON.parse(c.sources) as SourceRef[]).map((x) => `${x.uri}@${x.hash ?? "unhashed"}`)));
        const unlinked: string[] = [];
        for (const r of rows.filter((x) => x.entry === entry && x.added_sources)) {
          for (const sid of JSON.parse(r.added_sources) as string[]) {
            if (stillCited.has(sid) || unlinked.includes(sid)) continue;
            sql.exec(`DELETE FROM entry_sources WHERE entry = ? AND source = ?`, entry, sid);
            unlinked.push(sid);
          }
        }
        const trust = this.standingTrust(entry, e.trust);
        const v = Number(e.version) + 1;
        sql.exec(`UPDATE entries SET trust = ?, version = ?, updated_at = ? WHERE id = ?`, trust, v, now, entry);
        sql.exec(`INSERT INTO entry_versions VALUES (?, ?, ?, ?, ?, ?, ?)`, entry, v, e.status, e.body, actor,
          `corroboration by ${session} withdrawn: session rolled back${unlinked.length ? `; unlinked ${unlinked.join(", ")}` : ""}${trust !== e.trust ? `; trust ${e.trust} -> ${trust}` : ""}`, now);
        this.unsigned.add(entry);
        out.push({ entry, trust: { from: e.trust, to: trust }, unlinked });
      }
    });
    return out;
  }

  // ---------- reads ----------

  get(id: string): Entry | null {
    this.init();
    const sql = this.ctx.storage.sql;
    const e = sql.exec(`SELECT * FROM entries WHERE id = ?`, id).toArray()[0] as any;
    if (!e) return null;
    const sources = sql
      .exec(`SELECT s.* FROM sources s JOIN entry_sources es ON es.source = s.id WHERE es.entry = ? ORDER BY es.rowid`, id)
      .toArray() as any[];
    const parents = sql.exec(`SELECT parent FROM entry_parents WHERE entry = ?`, id).toArray().map((r: any) => r.parent as string);
    return {
      id: e.id,
      kind: e.kind,
      title: e.title,
      body: e.body,
      status: e.status,
      trust: e.trust,
      derivation: e.derivation as Derivation,
      origin: { agent: e.origin_agent, session: e.origin_session, supervisor: e.origin_supervisor, step: e.origin_step },
      version: e.version,
      created_at: e.created_at,
      updated_at: e.updated_at,
      sources: sources.map((s) => ({ id: s.id, uri: s.uri, hash: s.hash ?? undefined, kind: s.kind })),
      parents,
      signature: e.signature ?? undefined,
      conflict: (() => {
        const c = sql.exec(`SELECT * FROM conflicts WHERE status = 'open' AND (a = ? OR b = ?)`, id, id).toArray()[0] as any;
        return c ? { id: c.id, with: c.a === id ? c.b : c.a, reason: c.reason } : null;
      })(),
      // Withdrawn corroborations (their session was rolled back) no longer count and aren't shown here.
      corroborations: (sql.exec(`SELECT * FROM corroborations WHERE entry = ? AND withdrawn_at IS NULL ORDER BY n`, id).toArray() as any[]).map(
        (c): Corroboration => ({ agent: c.agent, session: c.session, supervisor: c.supervisor, step: c.step, sources: JSON.parse(c.sources), parents: JSON.parse(c.parents ?? "[]"), ...(c.echo ? { echo: true } : {}), judge: c.judge, confidence: c.confidence, at: c.at }),
      ),
      unsure: this.unsureFor(id),
      superseded_by: e.status === "superseded"
        ? ((sql.exec(`SELECT a FROM relations WHERE b = ? AND action = 'superseded' ORDER BY n DESC LIMIT 1`, id).toArray()[0] as any)?.a ?? null)
        : null,
    };
  }

  async getEntry(id: string) {
    return this.get(id);
  }

  /**
   * Retention, opt-in per space (the operator sets a policy; with none, nothing is ever pruned).
   * Deletes, older than the given number of days: recall receipts, judgment records, and the
   * in-between versions of a memory. A memory's first version (who wrote it, from what) and its
   * current version are custody records and always stay, as do the memories themselves, their
   * sources, parents, conflicts and tombstones. At most `batch` rows per kind per call, so a large
   * backlog is pruned over several calls; `more` says whether one may remain.
   */
  async prune(policy: { receipts_days?: number; relations_days?: number; versions_days?: number }, batch = 5000) {
    this.init();
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const cutoff = (days?: number) => (days && days > 0 ? now - days * 86_400_000 : null);
    const out = { receipts: 0, relations: 0, versions: 0, more: false };
    this.ctx.storage.transactionSync(() => {
      const r = cutoff(policy.receipts_days);
      if (r !== null) out.receipts = sql.exec(`DELETE FROM receipts WHERE n IN (SELECT n FROM receipts WHERE at < ? LIMIT ?) RETURNING 1`, r, batch).toArray().length;
      const j = cutoff(policy.relations_days);
      if (j !== null) out.relations = sql.exec(`DELETE FROM relations WHERE n IN (SELECT n FROM relations WHERE at < ? LIMIT ?) RETURNING 1`, j, batch).toArray().length;
      const v = cutoff(policy.versions_days);
      if (v !== null) {
        out.versions = sql.exec(
          `DELETE FROM entry_versions WHERE rowid IN (SELECT v.rowid FROM entry_versions v JOIN entries e ON e.id = v.id WHERE v.at < ? AND v.version > 1 AND v.version < e.version LIMIT ?) RETURNING 1`,
          v, batch,
        ).toArray().length;
      }
    });
    out.more = out.receipts >= batch || out.relations >= batch || out.versions >= batch;
    return out;
  }

  /** Stored memories in this scope, whatever their status: one COUNT(*), nothing read into memory. */
  async count(): Promise<number> {
    this.init();
    return Number(this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM entries`).one().n);
  }

  async recall(query: string, session: string, step: number, limit = 5) {
    this.init();
    const sql = this.ctx.storage.sql;
    const words = (query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2);
    let ids: { id: string; score: number }[] = [];
    if (words.length && this.fts) {
      try {
        ids = sql
          .exec(`SELECT id, bm25(entries_fts) AS score FROM entries_fts WHERE entries_fts MATCH ? ORDER BY score LIMIT 50`, words.join(" OR "))
          .toArray()
          .map((r: any) => ({ id: r.id as string, score: -Number(r.score) }));
      } catch {
        ids = [];
      }
    }
    if (!ids.length && words.length) {
      const all = sql.exec(`SELECT id, title, body FROM entries`).toArray() as any[];
      ids = all
        .map((r) => ({ id: r.id as string, score: words.filter((w) => `${r.title} ${r.body}`.toLowerCase().includes(w)).length }))
        .filter((r) => r.score > 0);
    }
    const ranked = ids
      .map((r) => ({ e: this.get(r.id)!, score: r.score }))
      .filter((r) => r.e && r.e.status !== "quarantined" && r.e.status !== "retracted")
      .sort((a, b) =>
        TRUST_WEIGHT[b.e.trust] - (STATUS_PENALTY[b.e.status] ?? 0) - (TRUST_WEIGHT[a.e.trust] - (STATUS_PENALTY[a.e.status] ?? 0)) ||
        b.score - a.score || b.e.updated_at - a.e.updated_at)
      .slice(0, limit)
      .map((r) => r.e);
    const now = Date.now();
    ranked.forEach((e, i) => sql.exec(`INSERT INTO receipts (entry, version, session, step, rank, at) VALUES (?, ?, ?, ?, ?, ?)`, e.id, e.version, session, step, i + 1, now));
    return ranked;
  }

  // Backward: the full chain behind an entry, within this scope.
  async why(id: string) {
    this.init();
    const chain: Entry[] = [];
    const seen = new Set<string>();
    const walk = (eid: string) => {
      if (seen.has(eid)) return;
      seen.add(eid);
      const e = this.get(eid);
      if (!e) return;
      chain.push(e);
      e.parents.forEach(walk);
    };
    walk(id);
    const erased = chain.length ? null : this.erasedAs(id);
    return erased ? { entry: null, chain, erased } : { entry: chain[0] ?? null, chain };
  }

  // Forward: entries derived from it, and every session that recalled any of them.
  async impact(id: string) {
    this.init();
    const affected = this.descendants([id]);
    const erased = this.erasedAs(id);
    return { entry: id, derived: affected.filter((x) => x !== id), recalledBy: this.sessionsThatRecalled(affected), ...(erased ? { erased } : {}) };
  }

  async history(id: string) {
    this.init();
    const rows = this.ctx.storage.sql.exec(`SELECT * FROM entry_versions WHERE id = ? ORDER BY version`, id).toArray();
    const erased = rows.length ? null : this.erasedAs(id);
    // An erased memory's history is one row saying so: no body, no earlier versions.
    return erased ? [{ id, version: null, status: "erased", body: null, actor: erased.actor, note: `erased (${erased.count} ${erased.count === 1 ? "memory" : "memories"} in this scope)`, at: erased.at }] : rows;
  }

  /**
   * What happened to this scope's memories, as events, newest first: those before `before` (a
   * time), at most `limit` of them plus any more from the same millisecond as the last one.
   */
  async activity(limit: number, before = Number.MAX_SAFE_INTEGER) {
    this.init();
    const rows = (table: string, where = "") => this.newest(table, where, before, limit);
    const raw = {
      versions: rows("entry_versions"),
      receipts: rows("receipts"),
      relations: rows("relations", "action IS NOT NULL"),
      corroborations: rows("corroborations"),
      unsure: rows("unsure"),
      tombstones: rows("tombstones"),
      conflicts: rows("conflicts"),
    };
    // Titles only for the memories these events name, not every memory in the scope.
    const ids = new Set<string>();
    for (const v of raw.versions) ids.add(v.id);
    for (const r of [...raw.receipts, ...raw.corroborations]) ids.add(r.entry);
    for (const r of raw.relations) ids.add(r.a), ids.add(r.b);
    for (const u of raw.unsure) ids.add(u.entry), ids.add(u.other);
    for (const c of raw.conflicts) ids.add(c.a), ids.add(c.b);
    const title = new Map(
      (this.ctx.storage.sql.exec(`SELECT id, title, origin_agent, origin_session FROM entries WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify([...ids])).toArray() as any[]).map((r) => [r.id, r]),
    );
    const t = (id: string) => title.get(id)?.title ?? id;
    const out: any[] = [];
    for (const v of raw.versions) {
      const e = title.get(v.id);
      if (v.version === 1) out.push({ at: v.at, kind: "write", entry: v.id, title: t(v.id), actor: e?.origin_agent ?? v.actor, session: e?.origin_session, detail: v.note });
      else out.push({ at: v.at, kind: "status", entry: v.id, title: t(v.id), status: v.status, actor: v.actor, detail: v.note });
    }
    for (const r of raw.receipts) out.push({ at: r.at, kind: "recall", entry: r.entry, title: t(r.entry), session: r.session, rank: r.rank });
    for (const r of raw.relations) {
      out.push({ at: r.at, kind: "judged", entry: r.a, other: r.b, title: t(r.a), otherTitle: t(r.b), relation: r.relation, confidence: r.confidence, judge: r.judge, action: r.action });
    }
    for (const c of raw.corroborations) out.push({ at: c.at, kind: "corroborated", entry: c.entry, title: t(c.entry), actor: c.agent, session: c.session, judge: c.judge, confidence: c.confidence, ...(c.echo ? { echo: true } : {}) });
    for (const u of raw.unsure) {
      out.push({ at: u.at, kind: "unsure", entry: u.entry, other: u.other, title: t(u.entry), otherTitle: t(u.other), relation: u.first_rel, confidence: u.first_conf, judge: u.first_judge, second: u.second_rel ? { relation: u.second_rel, confidence: u.second_conf, judge: u.second_judge } : null, status: u.status, decision: u.decision });
    }
    for (const x of raw.tombstones) out.push({ at: x.at, kind: "erased", actor: x.actor, count: x.count, detail: `${x.count} ${x.count === 1 ? "memory" : "memories"} erased` });
    for (const c of raw.conflicts) out.push({ at: c.at, kind: "conflict", entry: c.a, other: c.b, title: t(c.a), otherTitle: t(c.b), detail: c.reason, status: c.status, resolution: c.resolution });
    return newestPage(out, limit);
  }

  /**
   * One page of the scope's graph: memories oldest first (`after` is the previous page's `next`),
   * with the sources, parents, receipts, judgments and conflicts that belong to them. An edge
   * belongs to the page of its first memory, so paging through gives each edge once. Promotion
   * reviews come with the first page; the reviews route pages through all of them.
   */
  async graph(after: string | null = null, limit = PAGE_MAX) {
    this.init();
    const sql = this.ctx.storage.sql;
    const { items: page, next } = this.entryPage(after, limit);
    const ids = JSON.stringify(page.map((r) => r.id));
    const mine = `(SELECT value FROM json_each(?))`;
    return {
      entries: page.map((r) => this.get(r.id)),
      sources: sql.exec(`SELECT * FROM sources WHERE id IN (SELECT source FROM entry_sources WHERE entry IN ${mine})`, ids).toArray(),
      entrySources: sql.exec(`SELECT * FROM entry_sources WHERE entry IN ${mine}`, ids).toArray(),
      parents: sql.exec(`SELECT * FROM entry_parents WHERE entry IN ${mine}`, ids).toArray(),
      receipts: sql.exec(`SELECT entry, session, MIN(step) AS step, MIN(at) AS first_at, COUNT(*) AS times FROM receipts WHERE entry IN ${mine} GROUP BY entry, session`, ids).toArray(),
      reviews: after ? [] : this.byTime("reviews", null, limit).items,
      conflicts: sql.exec(`SELECT * FROM conflicts WHERE a IN ${mine} ORDER BY at`, ids).toArray(),
      relations: sql.exec(`SELECT * FROM relations WHERE action IS NOT NULL AND a IN ${mine} ORDER BY n`, ids).toArray(),
      next,
    };
  }

  // ---------- promotion reviews (used by the precedent scope) ----------

  async createReview(fromRef: string, title: string, original: string, proposed: string, removed: string[]) {
    this.init();
    const id = `r-${this.next("review")}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      id, fromRef, title, original, proposed, JSON.stringify(removed), Date.now(),
    );
    return this.ctx.storage.sql.exec(`SELECT * FROM reviews WHERE id = ?`, id).one();
  }

  async decideReview(id: string, approve: boolean, reviewer: string, prefix = "p") {
    this.init();
    const sql = this.ctx.storage.sql;
    const r = sql.exec(`SELECT * FROM reviews WHERE id = ?`, id).toArray()[0] as any;
    if (!r) throw new Error("Unknown review");
    if (r.status !== "pending") throw new Error(`Review already ${r.status}`);
    if (!approve) {
      sql.exec(`UPDATE reviews SET status = 'rejected', reviewer = ? WHERE id = ?`, reviewer, id);
      return { review: { ...r, status: "rejected", reviewer }, entry: null };
    }
    // The original is deliberately not stored in the precedent entry. Its provenance points to
    // "a matter" by an opaque reference, never to the client.
    const entry = await this.rememberInternal(prefix, {
      title: r.title,
      body: r.proposed,
      kind: "precedent",
      derivation: "promoted",
      sources: [{ uri: `matter:${r.from_ref}`, kind: "matter" }],
      origin: { agent: "review-gate", session: `review:${id}`, supervisor: reviewer, step: 0 },
    }, true);
    sql.exec(`UPDATE reviews SET status = 'approved', reviewer = ?, entry = ?, original = '[withheld after approval]' WHERE id = ?`, reviewer, entry.id, id);
    return { review: { ...r, status: "approved", reviewer, entry: entry.id, original: "[withheld after approval]" }, entry };
  }

  /** Promotion reviews, oldest first, one page at a time: `after` is the previous page's `next`. */
  async reviews(after: string | null = null, limit = PAGE_MAX) {
    this.init();
    return this.byTime("reviews", after, limit);
  }

  // A scope never expires on its own: whether it belongs to a demo is the Registry's to know, and a
  // demo's Registry deletes its scopes when the demo's hour is up (Registry.alarm). Scopes of demos
  // made before that armed their own alarm on first write, and this still honours one already set.
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
