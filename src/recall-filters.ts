import type { Entry, MetadataValue, RecallFilters } from "./types";

export interface NormalizedRecallFilters {
  source?: { uri?: string; version?: string };
  agent?: string;
  createdAfter?: number;
  createdBefore?: number;
  stale?: boolean;
  metadata?: Record<string, MetadataValue>;
}

/** Parse an epoch ms number or ISO 8601 timestamp string into epoch ms, or null if invalid. */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Validate and normalize optional recall filters; returns null when no filters are active. */
export function normalizeRecallFilters(
  raw: unknown,
): { ok: true; filters: NormalizedRecallFilters | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, filters: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "filters must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const out: NormalizedRecallFilters = {};
  let hasAny = false;

  if (obj.source !== undefined) {
    if (typeof obj.source === "string") {
      const uri = obj.source.trim();
      if (!uri) return { ok: false, error: "source must be a non-empty string or { uri, version }" };
      out.source = { uri };
      hasAny = true;
    } else if (typeof obj.source === "object" && obj.source !== null && !Array.isArray(obj.source)) {
      const s = obj.source as Record<string, unknown>;
      if (s.uri !== undefined && typeof s.uri !== "string") return { ok: false, error: "source.uri must be a string" };
      if (s.id !== undefined && typeof s.id !== "string") return { ok: false, error: "source.id must be a string" };
      if (s.version !== undefined && typeof s.version !== "string") return { ok: false, error: "source.version must be a string" };
      if (s.hash !== undefined && typeof s.hash !== "string") return { ok: false, error: "source.hash must be a string" };
      const uriRaw = (s.uri as string | undefined) ?? (s.id as string | undefined);
      const uri = uriRaw?.trim() || undefined;
      const version = (s.version as string | undefined) ?? (s.hash as string | undefined);
      if (!uri && version === undefined) {
        return { ok: false, error: "source object must specify uri (or id) or version (or hash)" };
      }
      out.source = { ...(uri ? { uri } : {}), ...(version !== undefined ? { version } : {}) };
      hasAny = true;
    } else {
      return { ok: false, error: "source must be a string or { uri, version }" };
    }
  }

  if (obj.agent !== undefined) {
    if (typeof obj.agent !== "string" || !obj.agent.trim()) {
      return { ok: false, error: "agent must be a non-empty string" };
    }
    out.agent = obj.agent.trim();
    hasAny = true;
  }

  if (obj.created_after !== undefined) {
    const ts = parseTimestamp(obj.created_after);
    if (ts === null) return { ok: false, error: "created_after must be a valid epoch ms number or ISO timestamp" };
    out.createdAfter = ts;
    hasAny = true;
  }

  if (obj.created_before !== undefined) {
    const ts = parseTimestamp(obj.created_before);
    if (ts === null) return { ok: false, error: "created_before must be a valid epoch ms number or ISO timestamp" };
    out.createdBefore = ts;
    hasAny = true;
  }

  if (obj.stale !== undefined) {
    if (typeof obj.stale !== "boolean") return { ok: false, error: "stale must be a boolean" };
    out.stale = obj.stale;
    hasAny = true;
  }

  if (obj.metadata !== undefined) {
    if (typeof obj.metadata !== "object" || obj.metadata === null || Array.isArray(obj.metadata)) {
      return { ok: false, error: "metadata must be an object of key/value pairs" };
    }
    const meta: Record<string, MetadataValue> = {};
    for (const [k, v] of Object.entries(obj.metadata as Record<string, unknown>)) {
      if (typeof v !== "string" && (typeof v !== "number" || !Number.isFinite(v)) && typeof v !== "boolean") {
        return { ok: false, error: `metadata.${k} must be a string, number, or boolean` };
      }
      meta[k] = v;
    }
    if (Object.keys(meta).length > 0) {
      out.metadata = meta;
      hasAny = true;
    }
  }

  return { ok: true, filters: hasAny ? out : null };
}

function entryMetadataField(entry: Entry, key: string): MetadataValue | undefined {
  switch (key) {
    case "kind": return entry.kind;
    case "status": return entry.status;
    case "trust": return entry.trust;
    case "derivation": return entry.derivation;
    case "version": return entry.version;
    case "agent":
    case "origin.agent":
      return entry.origin.agent;
    case "session":
    case "origin.session":
      return entry.origin.session;
    case "supervisor":
    case "origin.supervisor":
      return entry.origin.supervisor;
    case "step":
    case "origin.step":
      return entry.origin.step;
    default:
      return undefined;
  }
}

/** Return true if the entry satisfies all active recall filters. */
export function matchesRecallFilters(entry: Entry, filters: NormalizedRecallFilters | null): boolean {
  if (!filters) return true;

  if (filters.source) {
    const { uri, version } = filters.source;
    const matched = entry.sources.some((s) => {
      const uriOk = !uri || s.uri === uri || s.id === uri;
      const verOk = version === undefined || s.hash === version;
      return uriOk && verOk;
    });
    if (!matched) return false;
  }

  if (filters.agent !== undefined && entry.origin.agent !== filters.agent) return false;
  if (filters.createdAfter !== undefined && entry.created_at < filters.createdAfter) return false;
  if (filters.createdBefore !== undefined && entry.created_at > filters.createdBefore) return false;
  if (filters.stale === true && entry.status !== "stale") return false;
  if (filters.stale === false && entry.status === "stale") return false;

  if (filters.metadata) {
    for (const [k, expected] of Object.entries(filters.metadata)) {
      if (entryMetadataField(entry, k) !== expected) return false;
    }
  }

  return true;
}

/** Extract only recognized filter keys from a request/tool arguments object. */
export function pickRecallFilters(raw: Record<string, unknown>): RecallFilters | undefined {
  const filters: RecallFilters = {};
  let hasAny = false;
  if (raw.source !== undefined) { filters.source = raw.source as RecallFilters["source"]; hasAny = true; }
  if (raw.agent !== undefined) { filters.agent = raw.agent as string; hasAny = true; }
  if (raw.created_after !== undefined) { filters.created_after = raw.created_after as number | string; hasAny = true; }
  if (raw.created_before !== undefined) { filters.created_before = raw.created_before as number | string; hasAny = true; }
  if (raw.stale !== undefined) { filters.stale = raw.stale as boolean; hasAny = true; }
  if (raw.metadata !== undefined) { filters.metadata = raw.metadata as RecallFilters["metadata"]; hasAny = true; }
  return hasAny ? filters : undefined;
}
