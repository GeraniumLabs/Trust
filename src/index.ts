// Trust v1: agent memory that knows where every memory came from.
// Worker = API router + static demo page. Registry DO authorizes; Scope DOs store.

import { WorkerEntrypoint } from "cloudflare:workers";
import { Registry, type RetentionKey, type ScopeDef } from "./registry";
import { Scope } from "./scope";
import type { SourceRef, Derivation } from "./types";
import { authRoutes, currentUser, signInReady, type AuthEnv, type User } from "./auth";
import { keks, type KeyEnv } from "./keys";
import { observed, type ObserveEnv } from "./observe";
import { isProfile, judgeProfiles, type ProfileEnv } from "./judge";
import { limitParam, newestPage, PAGE_MAX } from "./page";
import { isJurisdiction, jurisdictionOf, JURISDICTIONS, newSpaceId, registryStub, scopeStub as scopeOf } from "./place";

export { Registry, Scope };

interface Env extends AuthEnv, KeyEnv, ObserveEnv {
  SCOPE: DurableObjectNamespace;
  REGISTRY: DurableObjectNamespace;
  ASSETS: Fetcher;
  // Persistent spaces are made by people signed in with GitHub (or by the operator's own Workers through the
  // Operator entrypoint); demo spaces by anyone. These limit how many. A day is 24 hours; "0" is no limit.
  TRUST_SPACES_PER_USER?: string; // persistent spaces per person a day, default 20
  TRUST_SPACES_PER_IP?: string; // demo spaces per visitor IP a day, default 10
  TRUST_SPACES_PER_DAY?: string; // all new spaces on the server a day, default 1000
  // "1" turns a piece of the open site off, for an operator who runs their own front end over a
  // service binding instead: TRUST_DISABLE_DEMO makes POST /api/demo answer 404, TRUST_DISABLE_NEW
  // makes the /new page answer 404. Unset (or any other value), both keep today's behaviour.
  TRUST_DISABLE_DEMO?: string;
  TRUST_DEV_NO_JURISDICTION?: string; // local dev only: see src/place.ts
  TRUST_DISABLE_NEW?: string;
}

const DEMO_SCOPES: ScopeDef[] = [
  { id: "northwind", label: "Northwind matter", client: "Northwind", kind: "matter", prefix: "n" },
  { id: "contoso", label: "Contoso matter", client: "Contoso", kind: "matter", prefix: "c" },
  { id: "precedent", label: "Firm precedent", client: "", kind: "precedent", prefix: "p" },
];
const SCOPE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCOPE_KINDS = ["matter", "project", "precedent"];
function validScope(s: any): ScopeDef {
  if (!s || !SCOPE_ID.test(String(s.id))) throw new Error("scope id must be 1-40 lowercase letters, digits or dashes");
  if (!SCOPE_KINDS.includes(s.kind)) throw new Error(`scope kind must be one of ${SCOPE_KINDS.join(", ")}`);
  return { id: s.id, label: String(s.label || s.id).slice(0, 120), kind: s.kind, client: s.client ? String(s.client).slice(0, 120) : "", prefix: s.id };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (message: string, status = 400) => json({ error: message }, status);
// A list read, one page at a time. The body stays a plain array, as before paging; when more
// remain, X-Next-Cursor holds the value to pass as ?after= for the next page.
const paged = ({ items, next }: { items: unknown[]; next: string | null }) => {
  const res = json(items);
  if (next !== null) res.headers.set("x-next-cursor", next);
  return res;
};

// A 404 for a browser page, in the same plain style as the sign-in pages in auth.ts.
const notFoundPage = () =>
  new Response(
    `<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Trust</title><body style="font:16px/1.5 system-ui;max-width:520px;margin:40px auto;padding:0 20px"><p>Not found.</p>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
  );

// Opaque, stable reference so promoted precedent can point to "a matter" without naming it.
async function opaqueRef(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// De-identify before anything crosses a wall: client names, then figures and money amounts.
function deidentify(text: string, clients: string[]) {
  const removed: string[] = [];
  let out = text;
  for (const c of clients.filter(Boolean)) {
    // Escape the name, and use lookarounds instead of \b, which misfires on names that start or
    // end in punctuation ("C++ Corp", ".io").
    const name = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${name}(['’]s)?(?![\\p{L}\\p{N}_])`, "giu");
    out = out.replace(re, (m) => {
      removed.push(m);
      return m.toLowerCase().endsWith("s") && /['’]s$/i.test(m) ? "the client's" : "the client";
    });
  }
  out = out.replace(/(\$|€|£)\s?\d[\d,.]*\s?(k|m|bn)?|\b\d+(\.\d+)?\s?%/gi, (m) => {
    removed.push(m);
    return "[figure]";
  });
  return { text: out, removed };
}

// Secrets never enter memory: a write that looks like it contains one is rejected outright.
const SECRET_PATTERNS: [string, RegExp][] = [
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["API key", /\b(sk|rk|pk)-[A-Za-z0-9_-]{20,}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["credential assignment", /\b(api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-\/+=]{16,}/i],
];
function findSecret(...texts: string[]) {
  const t = texts.join("\n");
  return SECRET_PATTERNS.find(([, re]) => re.test(t))?.[0] ?? null;
}

// For the audit: the memories that lost trust a removed memory lent them.
const loweredTrust = (r: { entry: string }[]) => (r.length ? `; trust lowered on ${r.map((x) => x.entry).join(", ")}` : "");

// A change counts as influenced only if it was merged after the session first recalled the memory.
function influenced(recalledBy: any[], changes: any[]) {
  const first = new Map<string, number>();
  for (const r of recalledBy) first.set(r.session, Math.min(first.get(r.session) ?? Infinity, Number(r.first_at)));
  return changes.filter((c) => first.has(c.session) && Number(c.at) >= first.get(c.session)!);
}

const DAY = 24 * 3600 * 1000;

/** Prune a space by its retention policy: each scope, then the audit. Logged to the audit. */
async function pruneSpace(env: Env, space: string, reg: Registry, policy: Partial<Record<RetentionKey, number>>, actor: string) {
  const scopes: Record<string, { receipts: number; relations: number; versions: number; more: boolean }> = {};
  for (const d of await reg.scopes()) scopes[d.id] = await (scopeOf(env, space, d.id) as unknown as Scope).prune(policy);
  const audit = await reg.pruneAudit(policy.audit_days);
  const total = (k: "receipts" | "relations" | "versions") => Object.values(scopes).reduce((n, s) => n + s[k], 0);
  await reg.logPrune(actor, `receipts ${total("receipts")}, relations ${total("relations")}, versions ${total("versions")}, audit ${audit}`);
  return { scopes, audit };
}
const limitOf = (v: string | undefined, d: number) => (v === undefined || v === "" || isNaN(Number(v)) ? d : Math.max(0, Number(v)));

/**
 * Who reached the Worker. Operator powers (creating spaces without a person, rotating admin keys,
 * erasing, starting and ending sessions without a token, reading as admin) come only through the
 * named `Operator` entrypoint below, which the operator's own Workers reach over a service binding
 * (`{ "service": "trust", "entrypoint": "Operator" }`). The public `fetch` never has them, whatever
 * headers a request carries: nothing a caller sends can make it the operator.
 */
interface Via {
  operator: boolean;
}
const PUBLIC: Via = { operator: false };
const OPERATOR: Via = { operator: true };

/**
 * Read-only admin for the operator's own Worker (U4): a GET through the Operator entrypoint that asks
 * for it with `X-Trust-Internal-Read: 1` counts as admin, for these reads only. The operator's control
 * plane never holds a space's admin token, but its logs, explorer and export need to read a space.
 * The header keeps the operator's other calls from reading as admin by accident; a public caller can
 * send it, and it changes nothing for them.
 */
const INTERNAL_READS = new Set(["", "scopes", "activity", "graph", "history", "why", "impact", "conflicts", "stats", "usage", "retention", "export"]);

/**
 * The per-space actions a GET may reach. Everything else changes something and needs POST (or
 * DELETE, for the space itself), so a link or an <img> on another site can never run it, even
 * though the owner's SameSite=Lax sign-in cookie rides along on top-level GETs.
 */
const GET_ACTIONS = new Set([...INTERNAL_READS, "verify", "reviews", "relations", "judge-config", "signing-key"]);
function methodAllowed(method: string, action: string | undefined) {
  if (method === "GET") return GET_ACTIONS.has(action ?? "");
  if (method === "DELETE") return !action;
  return method === "POST" && !!action;
}
/** What a signed-in owner may read with the cookie alone, without the admin key: the space page's reads. */
const OWNER_READS = INTERNAL_READS;
function internalRead(req: Request, via: Via, action: string | undefined) {
  return via.operator && req.method === "GET" && req.headers.get("x-trust-internal-read") === "1" && INTERNAL_READS.has(action ?? "");
}

const counter = (env: Env, name: string) => env.REGISTRY.get(env.REGISTRY.idFromName(`__limit:${name}`)) as unknown as Registry;
const tooMany = (what: string, retryAfter: number) =>
  new Response(JSON.stringify({ error: `${what} Try again in ${Math.ceil(retryAfter / 3600)} hour(s).` }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter) } });

const localRun = (req: Request) => {
  const ip = req.headers.get("cf-connecting-ip");
  return !ip || /^(127\.|::1$|::ffff:127\.)/.test(ip);
};

/** A 429 when this caller, or the whole server, has created its share of spaces today; else null. */
async function creationLimit(req: Request, env: Env, via: Via, user: User | null): Promise<Response | null> {
  if (user) {
    const mine = await counter(env, `user:${user.id}`).hit(limitOf(env.TRUST_SPACES_PER_USER, 20), DAY);
    if (!mine.ok) return tooMany("You've created as many spaces as one person can today.", mine.retryAfter);
  } else if (!via.operator && !localRun(req)) {
    // Per visitor, by the IP Cloudflare's edge reports. A local run (no IP, or a loopback one) has
    // no visitor to count and meets only the server-wide limit below, as before. This header only
    // picks a rate-limit bucket; it grants nothing.
    const ip = req.headers.get("cf-connecting-ip")!;
    const tag = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`trust-ip:${ip}`)))).slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
    const mine = await counter(env, `ip:${tag}`).hit(limitOf(env.TRUST_SPACES_PER_IP, 10), DAY);
    if (!mine.ok) return tooMany("You've created as many spaces as one visitor can today.", mine.retryAfter);
  }
  const all = await counter(env, "all").hit(limitOf(env.TRUST_SPACES_PER_DAY, 1000), DAY);
  if (!all.ok) return tooMany("This server has created as many spaces as it allows today.", all.retryAfter);
  return null;
}

const bearer = (req: Request) => req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;

// Constant-time comparison of two secrets (via their hashes, so lengths don't leak either).

const handler = {
  fetch: (req: Request, env: Env) => observed(req, env, "public", (r) => route(r, env, PUBLIC)),
};

/** The operator's own Workers, over a service binding to this entrypoint: see Via above. */
export class Operator extends WorkerEntrypoint<Env> {
  fetch(req: Request) {
    return observed(req, this.env, "operator", (r) => route(r, this.env, OPERATOR));
  }
}

async function route(req: Request, env: Env, via: Via): Promise<Response> {
  {
    const url = new URL(req.url);
    const signin = await authRoutes(req, env, url);
    if (signin) return signin;
    if (url.pathname.startsWith("/mcp/")) return mcp(req, env, url);
    // The /new page: wrangler.jsonc runs the Worker first for /new so this check can see it. Unset,
    // the Worker hands the request to the static site, which serves the same page as before.
    if (url.pathname === "/new" || url.pathname.startsWith("/new/")) {
      if (env.TRUST_DISABLE_NEW === "1") return notFoundPage();
      return env.ASSETS.fetch(req);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);

    const parts = url.pathname.split("/").filter(Boolean); // api, demo, :id, ...rest
    const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    try {
      const user = await currentUser(req, env);
      // GET /api/me -> who's signed in; GET /api/me/spaces -> their spaces;
      // POST /api/me/spaces/:id/admin-key -> a new admin key for one of them (the old one stops working).
      if (parts[1] === "me") {
        if (!user) return json({ error: "Sign in with GitHub to see your spaces.", signIn: signInReady(env) ? "/auth/github" : null }, 401);
        if (!parts[2] && req.method === "GET") return json(user);
        const mine = (env.REGISTRY.get(env.REGISTRY.idFromName(`__user:${user.id}`)) as unknown as Registry);
        if (parts[2] === "spaces" && !parts[3] && req.method === "GET") {
          const list = await mine.owned();
          for (const o of list) {
            const j = jurisdictionOf(o.space);
            if (j) Object.assign(o, { jurisdiction: j, name: (await (registryStub(env, o.space) as unknown as Registry).info().catch(() => null))?.name ?? "" });
          }
          return json(list.map((o) => ({ ...o, url: `${url.origin}/api/spaces/${o.space}` })));
        }
        if (parts[2] === "spaces" && parts[3] && parts[4] === "admin-key" && req.method === "POST") {
          const reg = registryStub(env, parts[3]) as unknown as Registry;
          const owner = await reg.owner().catch(() => null);
          if (owner?.id !== user.id) return fail("That isn't one of your spaces.", 404);
          return json({ space: parts[3], url: `${url.origin}/api/spaces/${parts[3]}`, adminToken: await reg.newAdminKey(`owner:${user.login}`) });
        }
        return fail("Not found", 404);
      }
      // Persistent spaces need a signed-in person (or the operator's own Worker); demos are open.
      if (parts[1] === "spaces" && parts.length === 2 && req.method === "POST" && !user && !via.operator) {
        return json({ error: "Sign in with GitHub to create a space.", signIn: signInReady(env) ? "/auth/github?return=/new/" : null }, 401);
      }
      // TRUST_DISABLE_DEMO=1: no throwaway demo spaces, so POST /api/demo answers 404, before any
      // limit is counted. For an operator whose own front end replaces the demos.
      if (parts[1] === "demo" && parts.length === 2 && req.method === "POST" && env.TRUST_DISABLE_DEMO === "1") {
        return fail("Not found", 404);
      }
      // POST /api/demo -> a throwaway demo space (an hour, capped).
      if (parts[1] === "demo" && parts.length === 2 && req.method === "POST") {
        const limited = await creationLimit(req, env, via, null);
        if (limited) return limited;
        const id = crypto.randomUUID().slice(0, 8);
        const reg = registryStub(env, id) as unknown as Registry;
        const { adminToken } = await reg.setup(DEMO_SCOPES);
        return json({ demo: id, scopes: DEMO_SCOPES, adminToken });
      }
      // POST /api/spaces -> a persistent space with its own scopes. Its admin token is returned once.
      // { name?, scopes: [{ id, label?, kind: "project" | "matter" | "precedent", client? }] }
      if (parts[1] === "spaces" && parts.length === 2 && req.method === "POST") {
        const defs = (Array.isArray(body.scopes) ? body.scopes : []).map(validScope);
        if (!defs.length || defs.length > 50) return fail("a space needs 1 to 50 scopes", 400);
        if (new Set(defs.map((d: ScopeDef) => d.id)).size !== defs.length) return fail("scope ids must be unique", 400);
        if (defs.filter((d: ScopeDef) => d.kind === "precedent").length > 1) return fail("a space has at most one precedent scope", 400);
        // Count against the creation limits only once the request is valid, so a malformed POST
        // doesn't use up a visitor's (or the server's) quota.
        const limited = await creationLimit(req, env, via, user);
        if (limited) return limited;
        // { jurisdiction: "eu" | "us" | "fedramp" } keeps the space's Registry and scopes in that
        // Cloudflare jurisdiction; the id starts with it (eu-...). Left out, the space is unrestricted.
        const jurisdiction = body.jurisdiction ?? undefined;
        if (jurisdiction !== undefined && !isJurisdiction(jurisdiction)) return fail(`jurisdiction must be one of ${JURISDICTIONS.join(", ")}`, 400);
        const id = newSpaceId(jurisdiction);
        const reg = registryStub(env, id) as unknown as Registry;
        const name = body.name ? String(body.name).slice(0, 120) : undefined;
        const { adminToken } = await reg.setup(defs, { persistent: true, name, owner: user ?? undefined });
        // The owner's list of spaces is a global object: for a space in a jurisdiction it holds only
        // the id, and the name is read from the space itself when the list is shown.
        if (user) await (env.REGISTRY.get(env.REGISTRY.idFromName(`__user:${user.id}`)) as unknown as Registry).own(id, jurisdiction ? "" : name ?? "");
        return json({ space: id, persistent: true, scopes: defs, adminToken, ...(jurisdiction ? { jurisdiction } : {}) });
      }
      // POST /api/spaces/:id/admin-key -> a new admin token for a space, from the operator's own
      // Worker through the Operator entrypoint (as space creation above): earlier
      // admin tokens stop working, the new one is returned once. Public requests get a plain 404,
      // so a leaked key can't be used to mint a fresh one from outside.
      if (parts[1] === "spaces" && parts[3] === "admin-key" && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const reg = registryStub(env, parts[2]) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        return json({ space: parts[2], url: `${url.origin}/api/spaces/${parts[2]}`, adminToken: await reg.newAdminKey("operator") });
      }
      // POST /api/spaces/:id/erase -> erase memories, from the operator's own Worker only (through the
      // Operator entrypoint, as admin-key above; public requests get a plain 404, even with the admin key).
      // { scope, actor } erases one scope; { all: true, actor } erases every scope in the space.
      // The space, its scopes and sessions stay; each erased scope keeps a tombstone (who, when,
      // how many, no content) that activity, why, history and impact report.
      if (parts[1] === "spaces" && parts[3] === "erase" && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const space = parts[2];
        const reg = registryStub(env, space) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        const all = body.all === true;
        if (all === (typeof body.scope === "string")) return fail("erase needs either { scope } or { all: true }", 400);
        const defs = await reg.scopes();
        const targets = all ? defs : defs.filter((d) => d.id === body.scope);
        if (!targets.length) return fail("Unknown scope", 404);
        const actor = String(body.actor || "operator").slice(0, 200);
        const stub = (scope: string) => scopeOf(env, space, scope) as unknown as Scope;
        const precedent = defs.find((d) => d.kind === "precedent")?.id ?? null;
        const erased: { scope: string; count: number; at: number }[] = [];
        for (const d of targets) {
          const out = await stub(d.id).erase(actor);
          // Promotion reviews of these memories wait in the precedent scope with their original text.
          if (precedent && d.id !== precedent && !(all && targets.some((t) => t.id === precedent)) && out.ids.length) {
            await stub(precedent).dropReviewsFrom(await Promise.all(out.ids.map((e) => opaqueRef(`${space}:${d.id}:${e}`))));
          }
          erased.push({ scope: d.id, count: out.count, at: out.at });
        }
        return json({ space, erased, total: erased.reduce((n, e) => n + e.count, 0) });
      }
      // POST /api/spaces/:id/retention -> set the space's retention policy, from the operator's own
      // Worker only (as erase above). { audit_days, receipts_days, relations_days, versions_days },
      // each days (fractions allowed), or 0 / null to keep that kind forever; keys left out stay.
      // No policy, the default, means nothing is pruned. POST /api/spaces/:id/prune runs a prune
      // now; otherwise one runs at most once a day, on a write to the space.
      if (parts[1] === "spaces" && (parts[3] === "retention" || parts[3] === "prune") && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const reg = registryStub(env, parts[2]) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        const actor = `operator:${String(body?.actor || "operator").slice(0, 200)}`;
        if (parts[3] === "prune") {
          const policy = await reg.claimPrune(true);
          if (!policy) return json({ space: parts[2], policy: {}, pruned: null });
          return json({ space: parts[2], policy, pruned: await pruneSpace(env, parts[2], reg, policy, actor) });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail("retention needs an object of settings", 400);
        const { actor: _a, ...settings } = body;
        try {
          return json({ space: parts[2], ...(await reg.setRetention(settings, actor)) });
        } catch (err) {
          return fail((err as Error).message, 400);
        }
      }
      // POST /api/spaces/:id/judge -> choose the space's memory judge, from the operator's own Worker
      // only (as erase above): { profile } names a profile from TRUST_JUDGE_PROFILES, "heuristic",
      // "workers-ai", or "default" (the server's own settings, as before). Every scope of the space
      // switches at once; GET judge-config shows the choice and where memory text goes.
      if (parts[1] === "spaces" && parts[3] === "judge" && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const reg = registryStub(env, parts[2]) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        const profile = body?.profile === null ? "default" : body?.profile;
        if (typeof profile !== "string" || !isProfile(env as unknown as ProfileEnv, profile)) {
          return fail(`profile must be one of ${["default", ...Object.keys(judgeProfiles(env as unknown as ProfileEnv).profiles)].join(", ")}`, 400);
        }
        await reg.setJudgeProfile(profile, `operator:${String(body.actor || "operator").slice(0, 200)}`);
        const defs = await reg.scopes();
        for (const id of [...defs.map((d) => d.id), "judge-scratch"]) await (scopeOf(env, parts[2], id) as unknown as Scope).reloadJudge();
        return json({ space: parts[2], ...(await (scopeOf(env, parts[2], "judge-scratch") as unknown as Scope).judgeConfig()) });
      }
      // POST /api/spaces/:id/quotas -> set a space's quotas, from the operator's own Worker only (as
      // erase above): { requests_per_minute, requests_per_month, writes_per_month, recalls_per_month },
      // each a whole number, or 0 / null for no limit; keys left out stay as they are. Answers with
      // the space's usage, as GET usage does. A request over a quota gets 429 with Retry-After.
      if (parts[1] === "spaces" && parts[3] === "quotas" && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const reg = registryStub(env, parts[2]) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail("quotas needs an object of limits", 400);
        const { actor, ...limits } = body;
        try {
          return json({ space: parts[2], ...(await reg.setQuotas(limits, `operator:${String(actor || "operator").slice(0, 200)}`)) });
        } catch (err) {
          return fail((err as Error).message, 400);
        }
      }
      // POST /api/spaces/:id/resign -> recover signatures after a signing-key rotation or loss, from the
      // operator's own Worker only (as erase above). { scope } or { all: true }, with { actor }.
      // Memories signed with TRUST_SIGNING_KEY_PREVIOUS are re-signed with the current key. Ones whose
      // signature can't be checked (unknown key, legacy, unsigned) are re-signed only with
      // { acceptUnverified: true }, and each records who vouched for it. Tampered ones are only listed.
      if (parts[1] === "spaces" && parts[3] === "resign" && !parts[4] && req.method === "POST") {
        if (!via.operator) return fail("Not found", 404);
        const space = parts[2];
        const reg = registryStub(env, space) as unknown as Registry;
        if (!(await reg.exists())) return fail("Not found", 404);
        if (!env.TRUST_SIGNING_KEY && !(await keks(env)).length) return fail("No signing key is configured (TRUST_KEK or TRUST_SIGNING_KEY): set one before re-signing.", 409);
        const all = body.all === true;
        if (all === (typeof body.scope === "string")) return fail("resign needs either { scope } or { all: true }", 400);
        const defs = await reg.scopes();
        const targets = all ? defs : defs.filter((d) => d.id === body.scope);
        if (!targets.length) return fail("Unknown scope", 404);
        const actor = String(body.actor || "operator").slice(0, 200);
        const scopes = [];
        for (const d of targets) {
          const stub = scopeOf(env, space, d.id) as unknown as Scope;
          scopes.push({ scope: d.id, ...(await stub.resignAll(actor, body.acceptUnverified === true)) });
        }
        // After a full re-sign nothing is signed with the space's previous keys, so they go, unless a
        // memory was tampered with: its key stays so it keeps reporting tampered, never something to vouch for.
        let dropped: string[] = [];
        if (all && !scopes.some((s) => s.tampered.length)) {
          dropped = await reg.dropPreviousKeys(`operator:${actor}`);
          if (dropped.length) for (const d of defs) await (scopeOf(env, space, d.id) as unknown as Scope).reloadKeys();
        }
        return json({ space, acceptUnverified: body.acceptUnverified === true, scopes, droppedKeys: dropped });
      }
      // Demo and persistent spaces share every other route: /api/demo/:id/... and /api/spaces/:id/...
      if ((parts[1] !== "demo" && parts[1] !== "spaces") || !parts[2]) return fail("Not found", 404);

      const demo = parts[2];
      const action = parts[3];
      // Casts: the generated RPC stub types exceed TS's depth limit for these return shapes.
      const reg = registryStub(env, demo) as unknown as Registry;
      if (!(await reg.exists())) return fail("This demo has expired. Start a new one.", 410);
      if (!methodAllowed(req.method, action)) return fail("Method not allowed", 405);
      const scopeStub = (scope: string) => scopeOf(env, demo, scope) as unknown as Scope;

      // Identity comes from the bearer token only. Agents get a token when an admin starts their
      // session; the admin token comes back when the space is created. A session id in the body
      // is accepted only as a cross-check against the token.
      const caller = await reg.authenticate(bearer(req));
      // A space's owner, signed in, may read it in the browser (GET of OWNER_READS only) without pasting its admin key.
      const ownerReading = !caller && req.method === "GET" && OWNER_READS.has(action ?? "") && !!user && (await reg.owner().catch(() => null))?.id === user.id;
      const isAdmin = caller?.kind === "admin" || ownerReading || (!caller && internalRead(req, via, action));
      // Only a request that got past authentication counts against the demo's op cap (and may trigger
      // a prune): anyone who merely knows a space id must not be able to use up its operations.
      // Everything below needs one of these, so an unauthenticated request ends in a 401 uncounted.
      if (caller || isAdmin) {
        await reg.countOp();
        // Retention: a space with a policy is pruned at most once a day, on a write (growth comes from
        // writes, and reads stay one call cheaper). Without a policy this never prunes anything.
        if (req.method === "POST" && action === "remember") {
          const policy = await reg.claimPrune();
          if (policy) await pruneSpace(env, demo, reg, policy, "retention");
        }
      }
      const agent = caller?.kind === "agent" ? caller.session : null;
      const needAdmin = () => (isAdmin ? null : fail("This needs the admin token for this space.", caller ? 403 : 401));
      const needAgent = () => {
        if (!agent) return fail(isAdmin ? "This is an agent action: use the agent's session token." : "This needs an agent token (from POST sessions).", isAdmin ? 403 : 401);
        if (body.session && body.session !== agent.id) return fail(`This token is for session ${agent.id}, not ${body.session}.`, 403);
        return null;
      };
      // Quotas: every request made with a token (or by the signed-in owner) is metered against the
      // limits the operator set for this space; remember also counts as a write, recall as a recall.
      // Reading usage is never refused, so a client over its quota can still see why.
      if ((caller || ownerReading) && action !== "usage") {
        const kind = req.method === "POST" && action === "remember" ? "write" : req.method === "POST" && action === "recall" ? "recall" : "request";
        const m = await reg.meter(kind);
        if (!m.ok) {
          const res = json({ error: `This space is over its quota: ${m.quota} is ${m.limit}.`, quota: m.quota, limit: m.limit, used: m.used }, 429);
          res.headers.set("retry-after", String(m.retryAfter));
          return res;
        }
      }
      // Reads of one scope: the admin may read any; an agent only what authorize() allows.
      const canRead = async (scope: string) => {
        if (isAdmin) return null;
        if (!agent) return fail("This needs a token.", 401);
        const a = await reg.authorize(agent.id, scope, "read");
        return a.ok ? null : fail(a.reason!, 403);
      };

      const spaceScopes = await reg.scopes();
      const scopeDef = (id: string) => spaceScopes.find((x) => x.id === id);
      const requireScope = (id: unknown): Response | null => (typeof id === "string" && scopeDef(id) ? null : fail("Unknown scope", 404));
      const precedent = spaceScopes.find((x) => x.kind === "precedent")?.id ?? null;

      // GET /api/spaces/:id -> the space and its scopes; DELETE -> delete it and all its memory.
      if (!action) {
        { const denied = needAdmin(); if (denied) return denied; }
        if (req.method === "GET") return json({ space: demo, ...(await reg.info()) });
        if (req.method === "DELETE") {
          if (body.confirm !== demo && url.searchParams.get("confirm") !== demo) return fail(`Deleting a space can't be undone. Repeat its id as confirm=${demo}.`, 400);
          const owner = await reg.owner();
          // Scopes first, then the registry: if this fails partway, the space still exists and the
          // delete can be repeated, instead of leaving scope data that nothing can reach.
          const ids = spaceScopes.map((d) => d.id);
          for (const sid of ids) await scopeStub(sid).destroy();
          await reg.destroy();
          if (owner) await (env.REGISTRY.get(env.REGISTRY.idFromName(`__user:${owner.id}`)) as unknown as Registry).disown(demo);
          return json({ deleted: demo, scopes: ids });
        }
        return fail("Not found", 404);
      }

      switch (action) {
        // GET signing-key -> the space's signing keys: kid, state, algorithm, never key material.
        // POST signing-key { reason, actor } -> change them (Registry.rotateKey). The space's admin
        // may make a routine rotation; "compromised", "migrate" and "rewrap" are for the operator's
        // own Worker. Re-sign afterwards (POST /api/spaces/:id/resign) to move memories to the new key.
        case "signing-key": {
          const operator = !caller && parts[1] === "spaces" && via.operator;
          if (!isAdmin && !operator) return needAdmin()!;
          if (req.method === "GET") return json({ space: demo, keys: await reg.keyringInfo() });
          if (req.method !== "POST") return fail("Method not allowed", 405);
          const reason = body.reason ?? "routine";
          if (!["routine", "compromised", "migrate", "rewrap"].includes(reason)) return fail("reason must be routine, compromised, migrate or rewrap", 400);
          if (reason !== "routine" && !operator) return fail("Only the operator can revoke, migrate or re-wrap a space's keys.", 403);
          if (!(await keks(env)).length) return fail("No master key is configured (TRUST_KEK), so spaces can't have their own signing keys.", 409);
          const by = operator ? `operator:${String(body.actor || "operator").slice(0, 200)}` : "admin";
          const keys = await reg.rotateKey(reason, by);
          for (const d of spaceScopes) await scopeStub(d.id).reloadKeys();
          return json({ space: demo, reason, current: keys.find((k) => k.state === "current")?.kid ?? null, keys });
        }

        case "scopes": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (req.method === "GET") return json(spaceScopes);
          const def = validScope(body);
          if (def.kind === "precedent" && precedent) return fail("this space already has a precedent scope", 400);
          await reg.addScope(def);
          return json(def);
        }

        case "sessions": {
          // The operator's own Worker through the Operator entrypoint (as for space
          // creation and admin-key rotation) may start and end sessions without a token, so a
          // hosted control plane that holds no admin tokens can issue and revoke agent credentials.
          // Persistent spaces only, like admin-key rotation; demo spaces keep needing their key.
          const operator = !caller && parts[1] === "spaces" && via.operator;
          // POST sessions/:id/end — the admin, the operator, or the agent ending its own session.
          if (parts[4] && parts[5] === "end") {
            if (req.method !== "POST") return fail("Method not allowed", 405);
            if (!isAdmin && !operator && agent?.id !== parts[4]) return fail("Only the admin or the session itself can end it.", caller ? 403 : 401);
            return json(await reg.endSession(parts[4], isAdmin ? "admin" : operator ? "operator" : agent!.agent));
          }
          if (!operator) { const denied = needAdmin(); if (denied) return denied; }
          // durable: true -> the token never expires; it works until the session is ended.
          return json(await reg.startSession(body.scope, body.agent, body.supervisor, { durable: body.durable === true }));
        }

        case "remember": {
          const denied = needAgent();
          if (denied) return denied;
          const s = agent!;
          const scope = body.scope ?? s.scope;
          const check = await reg.authorize(s.id, scope, "write");
          if (!check.ok) return fail(check.reason!, 403);
          const secret = findSecret(body.title ?? "", body.body ?? "", JSON.stringify(body.sources ?? []));
          if (secret) {
            await reg.logEvent(s.agent, "remember", scope, "rejected", `looked like it contained a ${secret}`);
            return fail(`Rejected: this memory looks like it contains a ${secret}. Secrets are never stored.`, 422);
          }
          const derivation = body.derivation ?? "observed";
          if (derivation !== "observed" && derivation !== "inferred" && derivation !== "stated") {
            return fail("derivation must be observed, inferred, or stated", 400);
          }
          // Origin comes from the session, never from the agent's own claim.
          const entry = await scopeStub(scope).remember(scopeDef(scope)?.prefix ?? scope, {
            title: body.title,
            body: body.body,
            kind: body.kind,
            sources: (body.sources ?? []) as SourceRef[],
            parents: body.parents ?? [],
            derivation: derivation as Derivation,
            origin: { agent: s.agent, session: s.id, supervisor: s.supervisor, step: Number(body.step ?? 0) },
          });
          if (entry.deduped) await reg.logEvent(s.agent, "remember", scope, "merged", `duplicate of ${entry.id}; ${entry.deduped.echo ? "an echo: this session had already recalled it" : "added as corroboration"} (${entry.deduped.judge})`);
          return json(entry);
        }

        // Judge without storing: { newer: {title, body, sources?}, older: [{...}] }. Used by eval/.
        case "judge": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (!body.newer?.title || !Array.isArray(body.older) || !body.older.length) return fail("newer and a non-empty older[] are required", 400);
          if (body.older.length > 16) return fail("at most 16 older memories per call", 400);
          return json(await scopeStub("judge-scratch").judgeOnly(body.newer, body.older));
        }

        case "judge-config": {
          { const denied = needAdmin(); if (denied) return denied; }
          return json(await scopeStub("judge-scratch").judgeConfig());
        }

        case "relations": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(parts[4]); if (bad) return bad; }
          const after = Math.max(0, Math.floor(Number(url.searchParams.get("after"))) || 0);
          return paged(await scopeStub(parts[4]).relations(after, limitParam(url.searchParams.get("limit"), PAGE_MAX, PAGE_MAX)));
        }

        case "recall": {
          const denied = needAgent();
          if (denied) return denied;
          const sid = agent!.id;
          const target = body.scope ?? agent!.scope;
          const auth = await reg.authorize(sid, target, "read");
          if (!auth.ok) return fail(auth.reason!, 403);
          const step = Number(body.step ?? 0);
          const own = await scopeStub(target).recall(body.query ?? "", sid, step, 5);
          let advisory: any[] = [];
          if (precedent && target !== precedent) {
            advisory = (await scopeStub(precedent).recall(body.query ?? "", sid, step, 3)).map((e) => ({ ...e, advisory: true }));
          }
          return json({ scope: target, results: [...own, ...advisory] });
        }

        case "why": {
          const [scope, id] = [parts[4], parts[5]];
          { const denied = await canRead(scope); if (denied) return denied; }
          return json(await scopeStub(scope).why(id));
        }

        case "impact": {
          const [scope, id] = [parts[4], parts[5]];
          { const denied = await canRead(scope); if (denied) return denied; }
          const impact = await scopeStub(scope).impact(id);
          const sessions = [...new Set(impact.recalledBy.map((r: any) => r.session as string))];
          return json({ ...impact, changes: influenced(impact.recalledBy, await reg.changesFor(sessions)) });
        }

        case "history": {
          const [scope, id] = [parts[4], parts[5]];
          { const denied = await canRead(scope); if (denied) return denied; }
          return json(await scopeStub(scope).history(id));
        }

        case "remove-source": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          const out = await scopeStub(body.scope).removeBySource(body.uri, "admin");
          const sessions = [...new Set(out.recalledBy.map((r: any) => r.session as string))];
          await reg.logEvent("admin", "remove_source", body.scope, "ok", `${body.uri}: quarantined ${out.quarantined.join(", ") || "nothing"}${loweredTrust(out.retrusted)}`);
          return json({ ...out, changes: influenced(out.recalledBy, await reg.changesFor(sessions)) });
        }

        case "rollback": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          const out = await scopeStub(body.scope).rollbackSession(body.session, "admin");
          await reg.logEvent("admin", "rollback_session", body.scope, "ok", `${body.session}: quarantined ${out.quarantined.join(", ") || "nothing"}${loweredTrust(out.retrusted)}`);
          return json(out);
        }

        case "changes": {
          { const denied = needAdmin(); if (denied) return denied; }
          return json(await reg.recordChange(body.session, body.ref, body.title));
        }

        case "promote": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          const entry = await scopeStub(body.scope).getEntry(body.entry);
          if (!entry) return fail("Unknown entry", 404);
          if (!precedent) return fail("This space has no precedent scope to promote into.", 400);
          const clients = spaceScopes.map((s) => s.client ?? "").filter(Boolean);
          const t = deidentify(entry.title, clients);
          const b = deidentify(entry.body, clients);
          const ref = await opaqueRef(`${demo}:${body.scope}:${entry.id}`);
          const review = await scopeStub(precedent).createReview(ref, t.text, entry.body, b.text, [...t.removed, ...b.removed]);
          await reg.logEvent("admin", "promote_request", body.scope, "pending", `${entry.id} -> review ${review.id}`);
          return json(review);
        }

        case "reviews": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (!precedent) return fail("This space has no precedent scope.", 400);
          if (req.method === "GET") return paged(await scopeStub(precedent).reviews(url.searchParams.get("after"), limitParam(url.searchParams.get("limit"), PAGE_MAX, PAGE_MAX)));
          const out = await scopeStub(precedent).decideReview(parts[4], !!body.approve, body.reviewer ?? "reviewer", scopeDef(precedent)?.prefix ?? precedent);
          await reg.logEvent(body.reviewer ?? "reviewer", "review", precedent, out.review.status, `${parts[4]}${out.entry ? ` -> ${out.entry.id}` : ""}`);
          return json(out);
        }

        case "walls": {
          { const denied = needAdmin(); if (denied) return denied; }
          return json(await reg.addWall(body.supervisor, body.scope, body.reason ?? "conflict"));
        }

        // The agent's decision on a pair: { session, scope, entry, other, relation, note }.
        case "relate": {
          const denied = needAgent();
          if (denied) return denied;
          const auth = await reg.authorize(agent!.id, body.scope ?? agent!.scope, "write");
          if (!auth.ok) return fail(auth.reason!, 403);
          body.scope ??= agent!.scope;
          try {
            const out = await scopeStub(body.scope).relate(body.entry, body.other, body.relation, auth.session.agent, body.note ?? "", auth.session.id);
            await reg.logEvent(auth.session.agent, "relate", body.scope, body.entry, `${body.relation} ${body.other}: ${out.action}`);
            return json(out);
          } catch (err) {
            return fail((err as Error).message, 400);
          }
        }

        case "retract": {
          const denied = needAgent();
          if (denied) return denied;
          const auth = await reg.authorize(agent!.id, body.scope ?? agent!.scope, "write");
          if (!auth.ok) return fail(auth.reason!, 403);
          body.scope ??= agent!.scope;
          // Its own session's memory is retracted; anyone else's is flagged for an admin (task #13).
          if (typeof body.entry !== "string" || !(await scopeStub(body.scope).getEntry(body.entry))) return fail("Unknown entry", 404);
          return json(await scopeStub(body.scope).retract(body.entry, auth.session.agent, body.reason ?? "retracted", auth.session.id));
        }

        case "source-changed": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          // Without both, nothing can be compared and the call would flag nothing yet answer 200.
          if (typeof body.uri !== "string" || !body.uri || typeof body.hash !== "string" || !body.hash) return fail("source-changed needs a uri and the new hash", 400);
          const out = await scopeStub(body.scope).sourceChanged(body.uri, body.hash, "source-watch");
          const sessions = [...new Set(out.recalledBy.map((r: any) => r.session as string))];
          await reg.logEvent("source-watch", "source_changed", body.scope, "ok", `${body.uri} -> ${body.hash}: flagged ${out.flagged.join(", ") || "nothing"}`);
          return json({ ...out, changes: influenced(out.recalledBy, await reg.changesFor(sessions)) });
        }

        case "reverify": {
          { const denied = needAdmin(); if (denied) return denied; }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          // Only a stale memory can be re-verified: quarantined, retracted, superseded or contested
          // ones have their own way back (rollback, conflicts), and an active one needs nothing.
          const entry = typeof body.entry === "string" ? await scopeStub(body.scope).getEntry(body.entry) : null;
          if (!entry) return fail("Unknown entry", 404);
          if (entry.status !== "stale") return fail(`Only a stale memory can be re-verified; this one is ${entry.status}.`, 409);
          return json(await scopeStub(body.scope).reverify(body.entry, body.reviewer ?? "reviewer", body.sources ?? []));
        }

        case "conflicts": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (req.method === "GET") {
            { const bad = requireScope(parts[4]); if (bad) return bad; }
            return paged(await scopeStub(parts[4]).conflicts(url.searchParams.get("after"), limitParam(url.searchParams.get("limit"), PAGE_MAX, PAGE_MAX)));
          }
          { const bad = requireScope(body.scope); if (bad) return bad; }
          const out = await scopeStub(body.scope).resolveConflict(parts[4], body.decision, body.reviewer ?? "reviewer", body.note ?? "");
          await reg.logEvent(body.reviewer ?? "reviewer", "resolve_conflict", body.scope, "ok", `${parts[4]}: ${body.decision}`);
          return json(out);
        }

        case "verify": {
          { const denied = await canRead(parts[4]); if (denied) return denied; }
          return json(await scopeStub(parts[4]).verify(parts[5]));
        }

        case "export": {
          { const denied = needAdmin(); if (denied) return denied; }
          // ?format=json -> the provenance export, read in pages so no caller has to hold a whole
          // space: GET export?format=json is the space (scopes, sessions, recorded changes);
          // GET export/:scope?format=json&after=&limit= is one page of that scope's memories, each
          // with every version, its sources and parents, and every recall of it.
          if (url.searchParams.get("format") === "json") {
            if (!parts[4]) {
              const info = await reg.info();
              const state = await reg.state();
              return json({ export: "trust-space", version: 1, space: demo, name: info.name, created_at: info.created_at, scopes: spaceScopes, sessions: state.sessions, changes: state.changes });
            }
            if (!scopeDef(parts[4])) return fail("Unknown scope", 404);
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
            return json(await scopeStub(parts[4]).exportPage(url.searchParams.get("after"), limit));
          }
          const sc = scopeDef(parts[4]);
          if (!sc) return fail("Unknown scope", 404);
          // The OKF bundle, a page of memories at a time (?after=&limit=, at most 500): follow `next`.
          return json(await scopeStub(sc.id).exportBundle(sc.label, url.searchParams.get("after"), limitParam(url.searchParams.get("limit"), PAGE_MAX, PAGE_MAX)));
        }

        // GET activity -> one time-ordered stream of what happened in the space: writes, recalls,
        // judge decisions, status changes, conflicts, sessions, merges and refusals. ?limit=, default
        // 1500, at most 5000. A full page carries `next`: pass it as ?before= for older events. Events
        // from the same millisecond stay on one page, so a page can run a little over the limit.
        case "activity": {
          { const denied = needAdmin(); if (denied) return denied; }
          const limit = limitParam(url.searchParams.get("limit"), 1500, 5000);
          const b = Number(url.searchParams.get("before"));
          const before = url.searchParams.has("before") && Number.isFinite(b) ? b : Number.MAX_SAFE_INTEGER;
          const events: any[] = [];
          for (const sc of spaceScopes) for (const e of await scopeStub(sc.id).activity(limit, before)) events.push({ ...e, scope: sc.id });
          events.push(...(await reg.activity(limit, before)));
          const page = newestPage(events, limit);
          const next = page.length >= limit ? page[page.length - 1].at : null;
          return json({ events: page, next, sessions: (await reg.state()).sessions, scopes: spaceScopes });
        }

        case "graph": {
          { const denied = needAdmin(); if (denied) return denied; }
          const state = await reg.state();
          const scopes: Record<string, unknown> = {};
          // Each scope's graph is one page (?limit=, default and at most 500 memories) with its own
          // `next`. ?scope=<id>&after=<next> returns the following page of that scope alone.
          const limit = limitParam(url.searchParams.get("limit"), PAGE_MAX, PAGE_MAX);
          const only = url.searchParams.get("scope");
          if (only !== null && !scopeDef(only)) return fail("Unknown scope", 404);
          for (const s of spaceScopes) if (only === null || s.id === only) scopes[s.id] = await scopeStub(s.id).graph(only === null ? null : url.searchParams.get("after"), limit);
          return json({ ...state, graphs: scopes });
        }

        // GET stats -> stored memory count per scope and the space total, for dashboards and plan
        // caps. One COUNT(*) per scope DO; entries are never deleted row-by-row, so this is a
        // short in-memory scan, cheap enough to call daily per space.
        // GET retention -> the policy the operator set (empty: nothing is pruned) and when it last ran.
        case "retention": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (req.method !== "GET") return fail("Not found", 404);
          return json(await reg.retention());
        }

        // GET usage -> this month's metered requests, writes and recalls, the last twelve months,
        // and the quotas the operator set (none means no limit).
        case "usage": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (req.method !== "GET") return fail("Not found", 404);
          return json(await reg.usage());
        }

        case "stats": {
          { const denied = needAdmin(); if (denied) return denied; }
          if (req.method !== "GET") return fail("Not found", 404);
          const counts: Record<string, number> = {};
          let total = 0;
          for (const s of spaceScopes) {
            const n = await scopeStub(s.id).count();
            counts[s.id] = n;
            total += n;
          }
          return json({ space: demo, scopes: counts, total });
        }

        default:
          return fail("Not found", 404);
      }
    } catch (e: any) {
      return fail(String(e?.message ?? e), 400);
    }
  }
}

(globalThis as any).__trustSelf = (req: Request, env: Env) => handler.fetch(req, env);
export default handler;

// ---------- MCP endpoint ----------
// Minimal MCP over streamable HTTP (JSON responses). Agents connect to /mcp/:demo and send their
// session token as `Authorization: Bearer ...`. The token is the agent's identity.

const MCP_TOOLS = [
  {
    name: "memory_recall",
    description: "Recall memories relevant to a query from this session's scope, plus advisory firm precedent. Every result carries its sources and origin.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, step: { type: "number" } }, required: ["query"] },
  },
  {
    name: "memory_remember",
    description: "Store a learning with the sources it was drawn from. Origin is recorded automatically. Memories without sources are stored as unverified. If the result has `unsure` notes, the memory judge couldn't tell how this memory relates to an existing one; each note gives its reading (and a second model's, if configured). Check the evidence and record your decision with memory_relate.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        sources: { type: "array", items: { type: "object", properties: { uri: { type: "string" }, hash: { type: "string" }, kind: { type: "string" } }, required: ["uri"] } },
        parents: { type: "array", items: { type: "string" } },
        derivation: { type: "string", enum: ["observed", "inferred", "stated"] },
        step: { type: "number" },
      },
      required: ["title", "body"],
    },
  },
  {
    name: "memory_relate",
    description: "Record your decision on how two memories in this scope relate, usually after an `unsure` note. contradicts opens a review; supersedes retires the other memory if yours has at least its trust (otherwise opens a review); duplicate folds your memory into the other as corroboration; refines and unrelated are logged.",
    inputSchema: {
      type: "object",
      properties: {
        entry: { type: "string", description: "The newer memory (usually yours)" },
        other: { type: "string", description: "The existing memory" },
        relation: { type: "string", enum: ["duplicate", "refines", "supersedes", "contradicts", "unrelated"] },
        note: { type: "string", description: "What you checked and why" },
      },
      required: ["entry", "other", "relation"],
    },
  },
  { name: "memory_retract", description: "Retract one of this scope's memories, with a reason. It stays in history.", inputSchema: { type: "object", properties: { entry: { type: "string" }, reason: { type: "string" } }, required: ["entry", "reason"] } },
  { name: "memory_why", description: "Explain a memory: its origin, sources and the memories it builds on.", inputSchema: { type: "object", properties: { entry: { type: "string" } }, required: ["entry"] } },
  { name: "memory_impact", description: "What a memory affected: derived memories, sessions that recalled it, and changes merged after.", inputSchema: { type: "object", properties: { entry: { type: "string" } }, required: ["entry"] } },
];

async function mcp(req: Request, env: Env, url: URL): Promise<Response> {
  const [, , demo, legacy] = url.pathname.split("/");
  if (req.method === "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const msg: any = await req.json().catch(() => null);
  if (!msg || msg.jsonrpc !== "2.0") return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  if (msg.id === undefined) return new Response(null, { status: 202 }); // notification
  const reply = (result: unknown) => json({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => json({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  // Every MCP request, the handshake included, needs an agent's session token.
  if (legacy) return error(-32001, "Session URLs are no longer accepted. Connect to /mcp/<space> and send the session token as Authorization: Bearer <token>.");
  const reg = registryStub(env, demo) as unknown as Registry;
  const token = bearer(req);
  const caller = await reg.authenticate(token).catch(() => null);
  if (caller?.kind !== "agent") return error(-32001, caller ? "MCP is for agents: use a session token, not the admin token." : "Missing, unknown, expired or revoked token.");

  if (msg.method === "initialize") {
    return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "trust", version: "0.1.0" }, instructions: "Agent memory with provenance. Cite sources when you remember; check sources when you recall." });
  }
  if (msg.method === "ping") return reply({});
  if (msg.method === "tools/list") return reply({ tools: MCP_TOOLS });
  if (msg.method !== "tools/call") return error(-32601, `Method not found: ${msg.method}`);

  // Tool calls go through the same HTTP API with the caller's token, so MCP gets exactly the
  // same authorization.

  const sess = caller.session;
  const session = sess.id;
  const a = msg.params?.arguments ?? {};
  const base = `${url.origin}/api/demo/${demo}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await (globalThis as any).__trustSelf(
      new Request(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          // The outer MCP request's id (set by observed()), so both log lines share it.
          ...(req.headers.get("x-request-id") ? { "x-request-id": req.headers.get("x-request-id")! } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
    return { status: r.status, data: await r.json() };
  };
  const validEntryId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9-]+$/.test(v);
  let out: { status: number; data: any };
  switch (msg.params?.name) {
    case "memory_recall": out = await call("POST", "/recall", { session, query: a.query, step: a.step ?? 0 }); break;
    case "memory_remember": out = await call("POST", "/remember", { session, scope: sess.scope, ...a }); break;
    case "memory_relate": out = await call("POST", "/relate", { session, scope: sess.scope, entry: a.entry, other: a.other, relation: a.relation, note: a.note }); break;
    case "memory_retract": out = await call("POST", "/retract", { session, scope: sess.scope, entry: a.entry, reason: a.reason }); break;
    case "memory_why":
      if (!validEntryId(a.entry)) return error(-32602, "Invalid entry id");
      out = await call("GET", `/why/${encodeURIComponent(sess.scope)}/${encodeURIComponent(a.entry)}`);
      break;
    case "memory_impact":
      if (!validEntryId(a.entry)) return error(-32602, "Invalid entry id");
      out = await call("GET", `/impact/${encodeURIComponent(sess.scope)}/${encodeURIComponent(a.entry)}`);
      break;
    default: return error(-32602, `Unknown tool: ${msg.params?.name}`);
  }
  return reply({ content: [{ type: "text", text: JSON.stringify(out.data, null, 2) }], isError: out.status >= 400 });
}
