// Judge: decides how a new memory relates to memories already in the scope.
//
//   duplicate    same claim; the new one adds nothing a reader would act on differently
//   refines      consistent with the older one and adds detail, scope, or an exception
//   supersedes   the older one was true before; the new one says it has changed
//   contradicts  both describe the same current state and cannot both be true
//   unrelated    different subject, even if the wording overlaps
//
// Backends:
//   heuristic    word overlap + negation + change markers. No network, always available.
//   workers-ai   Clef or Clef-Flash through the Workers AI binding (env.AI).
//   systemone    any /v1/systemone endpoint by base URL: local Kev via Ollama or llama.cpp,
//                hosted Jev, OpenRouter, LiteLLM, ...
//
// Every model call has a timeout and falls back to the heuristic, so a slow or failed model
// never blocks a write. Each judgment records which judge produced it.

export type Relation = "duplicate" | "refines" | "supersedes" | "contradicts" | "unrelated";
export const RELATIONS: Relation[] = ["duplicate", "refines", "supersedes", "contradicts", "unrelated"];

export interface MemoryText {
  title: string;
  body: string;
  sources?: string[];
  kind?: string;
}

export interface Judgment {
  relation: Relation;
  confidence: number;
  probabilities: Record<Relation, number>;
  judge: string; // e.g. "heuristic", "workers-ai:clef-flash", "systemone:kev-4b"
  fallback?: string; // why a model judgment fell back to the heuristic
  ms: number;
}

export interface Judge {
  name: string;
  judge(newer: MemoryText, older: MemoryText[]): Promise<Judgment[]>;
}

export interface JudgeEnv {
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  TRUST_JUDGE?: string; // auto | heuristic | workers-ai | systemone
  TRUST_JUDGE_MODEL?: string; // "@cf/cloudflare/clef-flash", "kev-4b", "jev", ...
  TRUST_JUDGE_URL?: string; // base URL for systemone, e.g. http://localhost:11434
  TRUST_JUDGE_KEY?: string; // bearer token for systemone (a secret)
  TRUST_JUDGE_TIMEOUT_MS?: string;
  // Override the bars a judgment must clear before Trust acts on it. JSON, either flat for all
  // model judges, {"duplicate":0.8}, or keyed by judge name, {"systemone:jev-latest":{"supersedes":0.75}}.
  TRUST_JUDGE_THRESHOLDS?: string;
  // Judgments under this confidence (any relation), or under their relation's bar, are "unsure":
  // Trust takes no action and tells the agent instead. Default 0.55.
  TRUST_JUDGE_UNSURE_BELOW?: string;
  // Optional second opinion on unsure pairs, reported to the agent alongside the first. It never
  // acts on its own. Same shape as the main judge settings.
  TRUST_JUDGE_SECOND?: string; // workers-ai | systemone
  TRUST_JUDGE_SECOND_MODEL?: string;
  TRUST_JUDGE_SECOND_URL?: string;
  TRUST_JUDGE_SECOND_KEY?: string;
}

// ---------- thresholds ----------
// A judgment changes nothing unless its confidence clears the bar for its relation. Duplicates
// have the highest bar in principle (a merge folds one write into another, the costliest
// mistake), then supersedes (retiring a memory that is still true).
//
// Models report confidence very differently, so each has its own profile, set from its own eval
// run (eval/results/*.json, Nov 21 2026). Jev is confident; Clef and Clef-Flash pick the right
// relation about as often but spread probability across all five, so their bars sit lower. In
// every run below, no wrong duplicate, supersede or contradiction cleared these bars.
export type Thresholds = Record<"duplicate" | "contradicts" | "supersedes" | "refines", number>;
export interface Profile extends Thresholds {
  unsure: number; // judgments under this go to the agent as unsure notes
}
export const MODEL_THRESHOLDS: Thresholds = { duplicate: 0.75, contradicts: 0.5, supersedes: 0.7, refines: 0.5 };
// The heuristic's confidences are fixed constants, not probabilities, so it keeps its own bars.
export const HEURISTIC_THRESHOLDS: Thresholds = { duplicate: 0.75, contradicts: 0.5, supersedes: 0.5, refines: 0.5 };
const DEFAULT_UNSURE = 0.55;

export const PROFILES: Record<string, Profile> = {
  // jev-latest: 96% correct actions at these bars, 8 of 160 sent to the agent.
  jev: { ...MODEL_THRESHOLDS, unsure: 0.55 },
  // Clef (27B): wrong supersedes all <= 0.47, correct >= 0.60; no wrong duplicates or
  // contradictions at any confidence. 89% correct actions, 21 of 160 sent to the agent.
  clef: { duplicate: 0.6, supersedes: 0.55, contradicts: 0.25, refines: 0.5, unsure: 0.35 },
  // Clef-Flash: wrong supersedes all <= 0.36, correct >= 0.42; no wrong duplicates or
  // contradictions. 88% correct actions, 19 of 160 sent to the agent.
  "clef-flash": { duplicate: 0.45, supersedes: 0.45, contradicts: 0.2, refines: 0.5, unsure: 0.25 },
};

// "workers-ai:clef-flash", "systemone:clef-flash" (self-hosted) -> clef-flash; "systemone:jev-1.13" -> jev.
export function profileFor(judge: string): Profile | null {
  const model = (judge.split(":")[1] ?? "").toLowerCase();
  if (model.startsWith("jev")) return PROFILES.jev;
  if (model.startsWith("clef-flash")) return PROFILES["clef-flash"];
  if (model === "clef" || model.startsWith("clef-")) return PROFILES.clef;
  return null;
}

function overridesFor(judge: string, env: Pick<JudgeEnv, "TRUST_JUDGE_THRESHOLDS">): Record<string, number> {
  let over: Record<string, unknown> = {};
  try {
    over = env.TRUST_JUDGE_THRESHOLDS ? JSON.parse(env.TRUST_JUDGE_THRESHOLDS) : {};
  } catch {
    over = {}; // a malformed override never blocks writes
  }
  const flat = Object.fromEntries(Object.entries(over).filter(([, v]) => typeof v === "number"));
  const keyed = over[judge] && typeof over[judge] === "object" ? (over[judge] as Record<string, number>) : {};
  const merged: Record<string, unknown> = { ...flat, ...keyed };
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(merged)) if (typeof v === "number" && v >= 0 && v <= 1) out[k] = v;
  return out;
}

export function thresholdsFor(judge: string, env: Pick<JudgeEnv, "TRUST_JUDGE_THRESHOLDS"> = {}): Thresholds {
  if (judge === "heuristic") return HEURISTIC_THRESHOLDS; // overrides never touch the heuristic
  const base: Thresholds = { ...MODEL_THRESHOLDS, ...(profileFor(judge) ?? {}) };
  const over = overridesFor(judge, env);
  const out = { ...base };
  for (const k of Object.keys(MODEL_THRESHOLDS) as (keyof Thresholds)[]) if (k in over) out[k] = over[k];
  return { duplicate: out.duplicate, contradicts: out.contradicts, supersedes: out.supersedes, refines: out.refines };
}

// ---------- heuristic ----------

const NEGATION = /\b(not|never|don['’]?t|do not|avoid|no longer|stop|shouldn['’]?t|must not|isn['’]?t|aren['’]?t|won['’]?t|cannot|can['’]?t)\b/i;
// Words that mark a change over time. Generic on purpose: "instead of" is left out because it
// usually states a preference, not a change.
const CHANGE = /\b(now|replaced|replacing|renamed|moved|migrated|switched|changed|as of|since v?\d|no longer|deprecated|upgraded|from now on|going forward|retired|removed|raised|reduced|lowered|increased|dropped|amended|extended|substituted|became|starting)\b/i;
const STOP = new Set("the and for with from that this into when then than are was were has have use using via its our all any also just only every each per".split(" "));
const stem = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
export const words = (t: string) =>
  new Set((t.toLowerCase().replace(/['’]s\b/g, "").match(/[a-z0-9_.()]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));
export const jaccard = (a: Set<string>, b: Set<string>) => {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / Math.max(1, a.size + b.size - inter);
};
// Share of the smaller memory's words found in the other one. Short memories need this:
// Jaccard punishes them for every extra word in the longer one.
const containment = (a: Set<string>, b: Set<string>) => {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / Math.max(1, Math.min(a.size, b.size));
};
const numbers = (t: string) => new Set(t.toLowerCase().match(/(?<![a-z])\d+(?:[.,:]\d+)*/g) ?? []); // skips "p50", "v2"

const onehot = (r: Relation, c: number): Record<Relation, number> => {
  const rest = (1 - c) / (RELATIONS.length - 1);
  return Object.fromEntries(RELATIONS.map((x) => [x, x === r ? c : rest])) as Record<Relation, number>;
};

export function heuristicRelation(newer: MemoryText, older: MemoryText): { relation: Relation; confidence: number } {
  const nt = `${newer.title} ${newer.body}`;
  const ot = `${older.title} ${older.body}`;
  const nw = words(nt);
  const ow = words(ot);
  const jac = jaccard(nw, ow);
  const con = containment(nw, ow);
  const shared = (newer.sources ?? []).some((s) => (older.sources ?? []).includes(s));
  const related = con >= 0.34 || (shared && con >= 0.2);
  if (!related) return { relation: "unrelated", confidence: Math.min(0.9, 0.6 + (0.34 - con)) };
  if (CHANGE.test(nt) && !CHANGE.test(ot)) return { relation: "supersedes", confidence: 0.55 };
  if (NEGATION.test(nt) !== NEGATION.test(ot)) return { relation: "contradicts", confidence: 0.55 };
  // Same wording around different figures (30 days vs 90 days) is a disagreement, never a duplicate.
  const nn = numbers(nt);
  const on = numbers(ot);
  // A figure from the older memory is gone and a new one took its place. Added figures alone
  // (a refinement adding a p95) don't count.
  if ([...on].some((x) => !nn.has(x)) && [...nn].some((x) => !on.has(x))) return { relation: "contradicts", confidence: 0.55 };
  // The heuristic only clears the merge bar (0.75) on identical text. On the eval sets its other
  // duplicate verdicts were right 29% of the time, and near-duplicates that add one detail are
  // exactly what it can't tell apart, so those are logged at 0.7 and never merged.
  const addsFigure = [...nn].some((x) => !on.has(x)); // new figures are new information
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (norm(nt) === norm(ot)) return { relation: "duplicate", confidence: 0.99 };
  if (!addsFigure && (jac >= 0.5 || (con >= 0.7 && nw.size <= ow.size * 1.3))) return { relation: "duplicate", confidence: 0.7 };
  let covered = 0;
  for (const w of ow) if (nw.has(w)) covered++;
  if (covered / Math.max(1, ow.size) >= 0.5 && (nw.size > ow.size || addsFigure)) return { relation: "refines", confidence: 0.55 };
  return { relation: "unrelated", confidence: 0.45 };
}

export class HeuristicJudge implements Judge {
  name = "heuristic";
  async judge(newer: MemoryText, older: MemoryText[]): Promise<Judgment[]> {
    const t0 = Date.now();
    return older.map((o) => {
      const { relation, confidence } = heuristicRelation(newer, o);
      return { relation, confidence, probabilities: onehot(relation, confidence), judge: this.name, ms: Date.now() - t0 };
    });
  }
}

// ---------- System One ----------

const CRITERIA: Record<Relation, string> = {
  duplicate: "States the same fact or instruction as the existing memory. Rewording or an extra citation does not count as new information.",
  refines: "Agrees with the existing memory and adds detail, scope, a condition, or an exception. Both stay true.",
  supersedes: "Says the existing memory used to be true but has changed: a newer version, a migration, a policy change, or a replacement.",
  contradicts: "Describes the same current situation as the existing memory, but both cannot be true, and nothing says it changed over time.",
  unrelated: "Is about a different subject, even if some words overlap.",
};

const brief = (m: MemoryText) => ({ title: m.title, body: m.body, ...(m.sources?.length ? { sources: m.sources } : {}) });

// One request covers every candidate: state holds the new memory and the existing ones,
// and there is one choice question per existing memory.
export function systemOneRequest(model: string, newer: MemoryText, older: MemoryText[]) {
  const existing: Record<string, unknown> = {};
  const questions: Record<string, unknown> = {};
  older.slice(0, 64).forEach((o, i) => {
    existing[`m${i}`] = brief(o);
    questions[`rel_m${i}`] = {
      type: "choice",
      instructions: `How does new_memory relate to existing.m${i}?`,
      criteria: CRITERIA,
    };
  });
  return {
    model,
    state: {
      task: "An AI agent wants to save new_memory to a shared memory store. Compare it with each existing memory.",
      new_memory: brief(newer),
      existing,
    },
    questions,
  };
}

export function parseSystemOne(resp: any, n: number, judge: string, ms: number): Judgment[] {
  const answers = resp?.answers ?? resp?.result?.answers;
  if (!answers) throw new Error("no answers in response");
  return Array.from({ length: n }, (_, i) => {
    const a = answers[`rel_m${i}`];
    if (!a || !RELATIONS.includes(a.choice)) throw new Error(`missing or invalid answer rel_m${i}`);
    const probabilities = Object.fromEntries(RELATIONS.map((r) => [r, Number(a.probabilities?.[r] ?? (r === a.choice ? 1 : 0))])) as Record<Relation, number>;
    return { relation: a.choice as Relation, confidence: Number(a.confidence ?? probabilities[a.choice as Relation]), probabilities, judge, ms };
  });
}

const withTimeout = <T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> => {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => {
    const err = new Error(`timed out after ${ms} ms`);
    ac.abort(err);
    rej(err);
  }, ms)));
  return Promise.race([fn(ac.signal), timeout]).finally(() => timer && clearTimeout(timer));
};

abstract class ModelJudge implements Judge {
  abstract name: string;
  constructor(protected timeoutMs: number, private fallback = new HeuristicJudge()) {}
  protected abstract call(body: unknown, signal?: AbortSignal): Promise<unknown>;
  protected abstract selector(): string;
  async judge(newer: MemoryText, older: MemoryText[]): Promise<Judgment[]> {
    if (!older.length) return [];
    const t0 = Date.now();
    try {
      const resp = await withTimeout((signal) => this.call(systemOneRequest(this.selector(), newer, older), signal), this.timeoutMs);
      return parseSystemOne(resp, Math.min(older.length, 64), this.name, Date.now() - t0);
    } catch (err) {
      const reason = `${this.name} failed: ${(err as Error).message}`;
      return (await this.fallback.judge(newer, older)).map((j) => ({ ...j, fallback: reason }));
    }
  }
}

export class WorkersAIJudge extends ModelJudge {
  name: string;
  constructor(private ai: NonNullable<JudgeEnv["AI"]>, private model = "@cf/cloudflare/clef-flash", timeoutMs = 1500) {
    super(timeoutMs);
    this.name = `workers-ai:${this.selector()}`;
  }
  protected selector() {
    return this.model.split("/").pop()!; // "@cf/cloudflare/clef-flash" -> "clef-flash"
  }
  protected call(body: unknown) {
    return this.ai.run(this.model, body);
  }
}

export class SystemOneJudge extends ModelJudge {
  name: string;
  constructor(private baseUrl: string, private model: string, private key?: string, timeoutMs = 5000) {
    super(timeoutMs);
    this.name = `systemone:${model}`;
  }
  protected selector() {
    return this.model;
  }
  protected async call(body: unknown, signal?: AbortSignal) {
    const url = `${this.baseUrl.replace(/\/+$/, "").replace(/\/v1\/systemone$/, "")}/v1/systemone`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
      body: JSON.stringify(body),
      signal,
    });
    // Keep the start of the error body: providers name the bad field or model there.
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
    return r.json();
  }
}

// ---------- unsure judgments ----------
// Every miss that mattered in the Jev eval came in at 0.50-0.54. Below the bar Trust does nothing
// automatically; the agent gets the judgment (and a second opinion, if configured) and decides.
// Order: TRUST_JUDGE_UNSURE_BELOW, then an "unsure" key in TRUST_JUDGE_THRESHOLDS, then the
// model's profile, then 0.55.
export function unsureBelow(env: Pick<JudgeEnv, "TRUST_JUDGE_UNSURE_BELOW" | "TRUST_JUDGE_THRESHOLDS"> = {}, judge = "") {
  const v = Number(env.TRUST_JUDGE_UNSURE_BELOW);
  if (env.TRUST_JUDGE_UNSURE_BELOW && Number.isFinite(v) && v > 0 && v <= 1) return v;
  if (judge && judge !== "heuristic") {
    const over = overridesFor(judge, env);
    if ("unsure" in over) return over.unsure;
    const p = profileFor(judge);
    if (p) return p.unsure;
  }
  return DEFAULT_UNSURE;
}

export function isUnsure(j: Judgment, env: JudgeEnv = {}) {
  const bar = j.relation === "refines" || j.relation === "unrelated" ? undefined : thresholdsFor(j.judge, env)[j.relation as keyof Thresholds];
  if (bar !== undefined && j.confidence >= bar) return false; // cleared its bar: Trust acts on it
  if (bar !== undefined) return true; // would act, but didn't clear the bar
  return j.confidence < unsureBelow(env, j.judge);
}

export function makeSecondJudge(env: JudgeEnv): Judge | null {
  if (!env.TRUST_JUDGE_SECOND) return null;
  const j = makeJudge({
    AI: env.AI,
    TRUST_JUDGE: env.TRUST_JUDGE_SECOND,
    TRUST_JUDGE_MODEL: env.TRUST_JUDGE_SECOND_MODEL,
    TRUST_JUDGE_URL: env.TRUST_JUDGE_SECOND_URL,
    TRUST_JUDGE_KEY: env.TRUST_JUDGE_SECOND_KEY,
    TRUST_JUDGE_TIMEOUT_MS: env.TRUST_JUDGE_TIMEOUT_MS,
  });
  return j.name === "heuristic" ? null : j; // a misconfigured second opinion is no second opinion
}

// auto: Clef-Flash when the Workers AI binding exists, otherwise a System One URL if set,
// otherwise the heuristic.
export function makeJudge(env: JudgeEnv): Judge {
  return resolveJudge(env).judge;
}

// Like makeJudge, but also says when the judge in use isn't the one that was asked for, so a
// missing binding or URL can't silently turn a model run into a heuristic run.
export function resolveJudge(env: JudgeEnv): { judge: Judge; requested: string; warning: string | null } {
  const mode = (env.TRUST_JUDGE || "auto").toLowerCase();
  let timeout: number | undefined;
  let timeoutWarning: string | null = null;
  if (env.TRUST_JUDGE_TIMEOUT_MS !== undefined && env.TRUST_JUDGE_TIMEOUT_MS !== "") {
    const parsed = Number(env.TRUST_JUDGE_TIMEOUT_MS);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      timeoutWarning = `Invalid TRUST_JUDGE_TIMEOUT_MS "${env.TRUST_JUDGE_TIMEOUT_MS}"; using default timeout.`;
    } else {
      timeout = parsed;
    }
  }
  const pick = (judge: Judge, warning: string | null = null) => ({ judge, requested: mode, warning });
  if (mode === "heuristic") return pick(new HeuristicJudge(), timeoutWarning);
  if ((mode === "workers-ai" || mode === "auto") && env.AI) return pick(new WorkersAIJudge(env.AI, env.TRUST_JUDGE_MODEL || "@cf/cloudflare/clef-flash", timeout ?? 1500), timeoutWarning);
  if ((mode === "systemone" || mode === "auto") && env.TRUST_JUDGE_URL) return pick(new SystemOneJudge(env.TRUST_JUDGE_URL, env.TRUST_JUDGE_MODEL || "kev-4b", env.TRUST_JUDGE_KEY, timeout ?? 5000), timeoutWarning);
  if (mode === "workers-ai") return pick(new HeuristicJudge(), "TRUST_JUDGE=workers-ai but there is no Workers AI binding (AI). Run `npm run dev`, not `dev:offline`, and check wrangler.jsonc has the ai binding. Using the heuristic.");
  if (mode === "systemone") return pick(new HeuristicJudge(), "TRUST_JUDGE=systemone but TRUST_JUDGE_URL is not set. Using the heuristic.");
  if (mode !== "auto") return pick(new HeuristicJudge(), `Unknown TRUST_JUDGE "${mode}". Using the heuristic.`);
  return pick(new HeuristicJudge());
}

// ---------- per-space judge choice ----------
// The operator defines named judges in TRUST_JUDGE_PROFILES and picks one per space. A profile
// replaces the whole judge setup for that space, second opinion included, so a space set to an
// on-Cloudflare judge never inherits the server's off-Cloudflare second opinion. Keys are named,
// never stored: key_secret is the name of a Worker secret holding the bearer token.
//
// TRUST_JUDGE_PROFILES='{"kev-eu":{"judge":"systemone","url":"https://kev.example.eu","model":"kev-4b","key_secret":"KEV_EU_KEY"}}'
//
// Always available: "default" (the server's TRUST_JUDGE* settings, as before), "heuristic"
// (nothing leaves the Worker) and "workers-ai" (Clef-Flash on Cloudflare's Workers AI).

export interface JudgeProfile {
  judge: "heuristic" | "workers-ai" | "systemone";
  model?: string;
  url?: string;
  key_secret?: string; // name of the Worker secret with the systemone bearer token
  second?: string; // name of another profile to ask for a second opinion on unsure pairs
}

export type ProfileEnv = JudgeEnv & { TRUST_JUDGE_PROFILES?: string } & Record<string, unknown>;

const BUILTIN_PROFILES: Record<string, JudgeProfile> = { heuristic: { judge: "heuristic" }, "workers-ai": { judge: "workers-ai" } };
const PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Every profile a space can be given, by name ("default" is the server's own settings). */
export function judgeProfiles(env: ProfileEnv): { profiles: Record<string, JudgeProfile>; warning: string | null } {
  const profiles: Record<string, JudgeProfile> = { ...BUILTIN_PROFILES };
  if (!env.TRUST_JUDGE_PROFILES) return { profiles, warning: null };
  let raw: unknown;
  try {
    raw = JSON.parse(env.TRUST_JUDGE_PROFILES);
  } catch {
    return { profiles, warning: "TRUST_JUDGE_PROFILES is not valid JSON; only the built-in profiles are available." };
  }
  const bad: string[] = [];
  for (const [name, p] of Object.entries((raw && typeof raw === "object" ? raw : {}) as Record<string, any>)) {
    const ok = PROFILE_NAME.test(name) && name !== "default" && p && ["heuristic", "workers-ai", "systemone"].includes(p.judge) && (p.judge !== "systemone" || typeof p.url === "string");
    if (ok) profiles[name] = { judge: p.judge, model: p.model, url: p.url, key_secret: p.key_secret, second: p.second };
    else bad.push(name);
  }
  return { profiles, warning: bad.length ? `TRUST_JUDGE_PROFILES: ignored ${bad.join(", ")} (needs a lowercase name, judge heuristic | workers-ai | systemone, and a url for systemone).` : null };
}

export function isProfile(env: ProfileEnv, name: string) {
  return name === "default" || name in judgeProfiles(env).profiles;
}

/**
 * The judge settings for a space set to `name`: the server's own for "default" (or an unknown
 * name, which the setter refuses anyway), otherwise only what the profile says.
 */
export function envForProfile(env: ProfileEnv, name: string | null | undefined): JudgeEnv {
  const { profiles } = judgeProfiles(env);
  const p = name && name !== "default" ? profiles[name] : undefined;
  if (!p) return env;
  const s = p.second && p.second !== name ? profiles[p.second] : undefined;
  const secret = (k?: string) => (k && typeof env[k] === "string" ? (env[k] as string) : undefined);
  return {
    AI: env.AI,
    TRUST_JUDGE_TIMEOUT_MS: env.TRUST_JUDGE_TIMEOUT_MS,
    TRUST_JUDGE_THRESHOLDS: env.TRUST_JUDGE_THRESHOLDS,
    TRUST_JUDGE_UNSURE_BELOW: env.TRUST_JUDGE_UNSURE_BELOW,
    TRUST_JUDGE: p.judge,
    TRUST_JUDGE_MODEL: p.model,
    TRUST_JUDGE_URL: p.url,
    TRUST_JUDGE_KEY: secret(p.key_secret),
    ...(s && s.judge !== "heuristic"
      ? { TRUST_JUDGE_SECOND: s.judge, TRUST_JUDGE_SECOND_MODEL: s.model, TRUST_JUDGE_SECOND_URL: s.url, TRUST_JUDGE_SECOND_KEY: secret(s.key_secret) }
      : {}),
  };
}

export type Egress = { where: "none" } | { where: "cloudflare"; service: "workers-ai" } | { where: "external"; host: string };

/** Where memory text goes when this judge runs. */
export function egressOf(judgeName: string, url: string | undefined): Egress {
  if (judgeName.startsWith("systemone:")) {
    let host = "unknown";
    try {
      host = new URL(url ?? "").host;
    } catch {}
    return { where: "external", host };
  }
  if (judgeName.startsWith("workers-ai:")) return { where: "cloudflare", service: "workers-ai" };
  return { where: "none" };
}
