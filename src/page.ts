// Paging for list reads, so no response has to hold a whole space.

/** The most rows one page returns, and the default when a caller names no limit. */
export const PAGE_MAX = 500;

/** A caller's ?limit=, clamped to 1..max, or the default. */
export const limitParam = (v: string | null, def: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number(v)) || def));

/** Cursor "<number>:<id>" -> [number, id]; a missing or malformed cursor starts from the beginning. */
export function splitCursor(after: string | null): [number, string] {
  const cut = after ? after.indexOf(":") : -1;
  const at = cut > 0 ? Number(after!.slice(0, cut)) : NaN;
  return Number.isFinite(at) ? [at, after!.slice(cut + 1)] : [-1, ""];
}

/** Rows fetched with LIMIT limit + 1 -> the page and, when more remain, the cursor of its last row. */
export function pageOf<T>(rows: T[], limit: number, cursor: (row: T) => string) {
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit && items.length ? cursor(items[items.length - 1]) : null };
}

/**
 * Events from several sources, each already holding its newest `limit` before the cursor plus any
 * ties with its last one -> newest first, cut after the `limit`-th event but keeping every event
 * from that same millisecond, so the next page (before = `next`) neither repeats nor skips one.
 */
export function newestPage<T extends { at: number }>(events: T[], limit: number) {
  events.sort((a, b) => b.at - a.at);
  if (events.length <= limit) return events;
  const last = events[limit - 1].at;
  return events.filter((e) => e.at >= last);
}
