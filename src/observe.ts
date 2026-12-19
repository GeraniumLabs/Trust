// Structured request logs and metrics, per space. Every /api and /mcp request is logged once as a
// JSON line (Workers Logs indexes its fields, so an operator can filter by space, route or status),
// and, when the operator binds an Analytics Engine dataset as TRUST_METRICS, written as a data point
// for error-rate and latency charts per space. Nothing from a request body, no token and no cookie
// is ever logged: only the route's shape, the space id, the status and the time it took.

/** The part of an Analytics Engine dataset binding this uses. */
export interface MetricsDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}
export interface ObserveEnv {
  TRUST_METRICS?: MetricsDataset; // optional Analytics Engine dataset binding
  TRUST_REQUEST_LOGS?: string; // "0" turns the JSON request log lines off
}

export interface RequestRecord {
  type: "trust.request";
  level: "info" | "warn" | "error";
  id: string;
  at: number;
  method: string;
  route: string; // the route's shape, with ids replaced: /api/spaces/:space/history/:arg/:arg
  space: string | null;
  action: string | null;
  status: number;
  ms: number;
  via: "public" | "operator";
  auth: "bearer" | "cookie" | "none"; // what the caller presented, never its value
  error?: string; // only for a request that threw (status 500)
}

// A caller's own request id is kept for correlation if it's short and plain; otherwise a new one.
const ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Where a request went, as a space id, an action and a route shape without other ids. */
export function describe(url: URL): { route: string; space: string | null; action: string | null } {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "mcp") return { route: parts[1] ? "/mcp/:space" : "/mcp", space: parts[1] ?? null, action: "mcp" };
  if (parts[0] !== "api") return { route: url.pathname, space: null, action: null };
  if ((parts[1] === "demo" || parts[1] === "spaces") && parts[2]) {
    const rest = parts.slice(4).map(() => ":arg");
    return { route: ["", "api", parts[1], ":space", ...(parts[3] ? [parts[3]] : []), ...rest].join("/"), space: parts[2], action: parts[3] ?? "" };
  }
  // /api/me, /api/me/spaces/:id/admin-key, POST /api/demo and /api/spaces (create).
  const shape = parts.map((p, i) => (i >= 2 && parts[1] === "me" && parts[i - 1] === "spaces" ? ":space" : p));
  const space = parts[1] === "me" && parts[2] === "spaces" && parts[3] ? parts[3] : null;
  return { route: "/" + shape.join("/"), space, action: parts[1] ?? null };
}

/**
 * Run a request through `handle`, then log it and record its metrics. The response carries
 * X-Request-Id, the same id as the log line, so a caller (or trusthq) can find it. `handle` gets
 * the request with X-Request-Id set to that id, so a call it makes back into the API (an MCP tool
 * call) can pass the id on and log under the same one.
 */
export async function observed(req: Request, env: ObserveEnv, via: "public" | "operator", handle: (req: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/mcp/")) return handle(req);
  const given = req.headers.get("x-request-id");
  const id = given && ID.test(given) ? given : crypto.randomUUID();
  const start = Date.now();
  let res: Response | null = null;
  let thrown: unknown = null;
  try {
    let tagged = req;
    if (given !== id) {
      const headers = new Headers(req.headers);
      headers.set("x-request-id", id);
      tagged = new Request(req, { headers });
    }
    res = await handle(tagged);
  } catch (e) {
    thrown = e;
  }
  const status = res?.status ?? 500;
  const where = describe(url);
  const rec: RequestRecord = {
    type: "trust.request",
    level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
    id,
    at: start,
    method: req.method,
    ...where,
    status,
    ms: Date.now() - start,
    via,
    auth: req.headers.has("authorization") ? "bearer" : req.headers.has("cookie") ? "cookie" : "none",
    ...(thrown ? { error: String((thrown as Error)?.message ?? thrown).slice(0, 300) } : {}),
  };
  record(env, rec);
  if (thrown) throw thrown;
  const out = new Response(res!.body, res!); // headers of a fetched response can be immutable
  out.headers.set("x-request-id", id);
  return out;
}

export function record(env: ObserveEnv, rec: RequestRecord) {
  if (env.TRUST_REQUEST_LOGS !== "0") {
    const line = JSON.stringify(rec);
    if (rec.level === "error") console.error(line);
    else console.log(line);
  }
  try {
    env.TRUST_METRICS?.writeDataPoint({
      indexes: [rec.space ?? "-"],
      blobs: [rec.route, rec.method, String(rec.status), rec.via, rec.action ?? ""],
      doubles: [rec.ms, rec.status],
    });
  } catch {
    // Metrics are best effort: a full or missing dataset never fails a request.
  }
}
