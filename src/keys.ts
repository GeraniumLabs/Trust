// Signing keys. Each space has its own keyring of random HMAC keys, made when the space is created
// and kept in the space's Registry only in wrapped form: AES-256-GCM under the deployment's master
// key, TRUST_KEK. The master key lives in a secret store (a Secrets Store binding, or a plain Worker
// secret); it is never written to storage. Raw space keys exist only in memory, are never returned
// by any route and never logged.
//
// TRUST_SIGNING_KEY, the single server-wide key from before keyrings, still signs for spaces that
// don't have a keyring yet, and is imported into each space's keyring as its previous key on the
// space's first write, so nothing it signed stops verifying.

/** A Secrets Store binding (`secrets_store_secrets` in wrangler.jsonc) has an async get(). */
export type SecretValue = string | { get(): Promise<string> } | undefined;

export interface KeyEnv {
  TRUST_KEK?: SecretValue;
  // The master key before the last master-key rotation: keys it wrapped still unwrap.
  TRUST_KEK_PREVIOUS?: SecretValue;
  TRUST_SIGNING_KEY?: string;
  TRUST_SIGNING_KEY_PREVIOUS?: string;
}

/** The algorithm every keyring key uses today. Each key records its own, so another can be added later. */
export const ALG = "HS256";

export type KeyState = "current" | "previous" | "revoked";

/** A keyring row as the Registry stores it. `wrapped` is base64 of iv || AES-GCM ciphertext. */
export interface WrappedKey {
  kid: string;
  alg: string;
  state: KeyState;
  wrapped: string;
  kek_id: string;
  created_at: number;
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function secret(v: SecretValue): Promise<string | null> {
  if (!v) return null;
  if (typeof v === "string") return v || null;
  try {
    return (await v.get()) || null;
  } catch {
    return null; // a binding whose secret was deleted: treated as not set
  }
}

/** A short, public id for a signing key (as in change 8), so a signature says which key made it. */
export async function keyId(key: string | Uint8Array) {
  const raw = typeof key === "string" ? enc.encode(key) : key;
  const d = await crypto.subtle.digest("SHA-256", new Uint8Array([...enc.encode("trust-signing-key-id:"), ...raw]));
  return hex(d).slice(0, 8);
}

export interface Kek {
  id: string;
  key: CryptoKey;
}

async function kekFrom(value: string): Promise<Kek> {
  // Any long random string works (e.g. `openssl rand -hex 32`): its SHA-256 is the AES-256 key.
  const material = await crypto.subtle.digest("SHA-256", enc.encode(`trust-kek:${value}`));
  const id = hex(await crypto.subtle.digest("SHA-256", enc.encode(`trust-kek-id:${value}`))).slice(0, 8);
  return { id, key: await crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]) };
}

/** The current master key and the previous one, if set. Empty when TRUST_KEK isn't configured. */
export async function keks(env: KeyEnv): Promise<Kek[]> {
  const out: Kek[] = [];
  for (const v of [env.TRUST_KEK, env.TRUST_KEK_PREVIOUS]) {
    const s = await secret(v);
    if (s) out.push(await kekFrom(s));
  }
  return out;
}

// The space id and the key id are bound into each wrapping, so a wrapped key copied into another
// space, or under another kid, won't unwrap.
const aad = (space: string, kid: string) => enc.encode(`trust-key:${space}:${kid}`);

export async function wrap(kek: Kek, space: string, kid: string, raw: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(space, kid) }, kek.key, raw));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

/** The raw key, or null when no master key held here wrapped it (or it was tampered with). */
export async function unwrap(all: Kek[], space: string, k: WrappedKey): Promise<Uint8Array | null> {
  const kek = all.find((x) => x.id === k.kek_id);
  if (!kek) return null;
  const data = unb64(k.wrapped);
  try {
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12), additionalData: aad(space, k.kid) }, kek.key, data.slice(12));
    return new Uint8Array(raw);
  } catch {
    return null;
  }
}

/** A new random key for a space, wrapped under the current master key. */
export async function newWrappedKey(kek: Kek, space: string, state: KeyState): Promise<WrappedKey> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const kid = await keyId(raw);
  return { kid, alg: ALG, state, wrapped: await wrap(kek, space, kid, raw), kek_id: kek.id, created_at: Date.now() };
}

/** An existing key (the legacy server key) wrapped into a space's keyring. */
export async function importWrappedKey(kek: Kek, space: string, key: string, state: KeyState): Promise<WrappedKey> {
  const raw = enc.encode(key);
  const kid = await keyId(raw);
  return { kid, alg: ALG, state, wrapped: await wrap(kek, space, kid, raw), kek_id: kek.id, created_at: Date.now() };
}

/** A key ready to sign or verify with: never extractable. */
export interface SigningKey {
  kid: string;
  state: KeyState;
  key: CryptoKey;
}

export async function hmacKey(raw: Uint8Array | string) {
  const bytes = typeof raw === "string" ? enc.encode(raw) : raw;
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function hmacHex(key: CryptoKey, text: string) {
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
