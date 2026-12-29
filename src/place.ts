// Where a space's data lives. A space created with a jurisdiction gets an id that starts with it
// ("eu-3f9a0c1d2e4b"), and its Registry and every one of its Scopes are created in that Cloudflare
// jurisdiction, so they run and store data only there. The region is read from the id itself, so
// routing needs no lookup and can't lose it. Ids without a prefix (every space created before this,
// and every demo) keep using the unrestricted namespace, unchanged.
//
// Cloudflare still logs Durable Object ids outside the jurisdiction for billing, and the Worker that
// routes a request can run anywhere; see README "Data residency".

export const JURISDICTIONS = ["eu", "us", "fedramp"] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number];

export function isJurisdiction(v: unknown): v is Jurisdiction {
  return typeof v === "string" && (JURISDICTIONS as readonly string[]).includes(v);
}

/** The jurisdiction a space id names, or undefined for an unrestricted space. */
export function jurisdictionOf(space: string): Jurisdiction | undefined {
  const i = space.indexOf("-");
  if (i <= 0) return undefined;
  const p = space.slice(0, i);
  return isJurisdiction(p) ? p : undefined;
}

/** A new space id, in a jurisdiction or not. */
export function newSpaceId(jurisdiction?: Jurisdiction): string {
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return jurisdiction ? `${jurisdiction}-${id}` : id;
}

type Namespaces = {
  REGISTRY: DurableObjectNamespace;
  SCOPE: DurableObjectNamespace;
  // Local development only: workerd doesn't implement jurisdictions, so "1" routes a prefixed
  // space to the unrestricted namespace instead of failing. Never set it in a deployment.
  TRUST_DEV_NO_JURISDICTION?: string;
};

/** The namespace a space's objects belong in: restricted to its jurisdiction when it has one. */
export function namespaceFor(ns: DurableObjectNamespace, space: string, env: Pick<Namespaces, "TRUST_DEV_NO_JURISDICTION"> = {}): DurableObjectNamespace {
  const j = jurisdictionOf(space);
  return j && env.TRUST_DEV_NO_JURISDICTION !== "1" ? ns.jurisdiction(j) : ns;
}

/** The stub of a space's Registry. */
export function registryStub(env: Pick<Namespaces, "REGISTRY" | "TRUST_DEV_NO_JURISDICTION">, space: string) {
  const ns = namespaceFor(env.REGISTRY, space, env);
  return ns.get(ns.idFromName(space));
}

/** The stub of one of a space's Scopes (named "<space>:<scope>", as before). */
export function scopeStub(env: Pick<Namespaces, "SCOPE" | "TRUST_DEV_NO_JURISDICTION">, space: string, scope: string) {
  const ns = namespaceFor(env.SCOPE, space, env);
  return ns.get(ns.idFromName(`${space}:${scope}`));
}
