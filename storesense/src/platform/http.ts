import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ZodError, type z, type ZodTypeAny } from "zod";
import { childOf, currentContext, parseTraceparent, runWithContext, toTraceparent } from "./context.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Logger } from "./log.js";
import type { Registry } from "./metrics.js";

/**
 * A small HTTP framework on node:http, so nothing is hidden behind Express:
 * routing with params, JSON bodies with a size limit, request ids and trace
 * context, latency histograms per route, consistent error responses, and the
 * three endpoints every service needs (/healthz, /readyz, /metrics).
 */
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
}

export interface Req {
  method: string;
  path: string;
  route: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  raw: IncomingMessage;
  /** Parse and validate the JSON body. */
  body<S extends ZodTypeAny>(schema: S): Promise<z.output<S>>;
  signal: AbortSignal; // aborts if the client disconnects: stop work nobody will read
}
export type Handler = (req: Req, res: ServerResponse) => unknown;

interface Route { method: string; pattern: string; re: RegExp; keys: string[]; handler: Handler }

export class Router {
  private routes: Route[] = [];
  private add(method: string, pattern: string, handler: Handler) {
    const keys: string[] = [];
    const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return "([^/]+)"; }) + "/?$");
    this.routes.push({ method, pattern, re, keys, handler });
    return this;
  }
  get(p: string, h: Handler) { return this.add("GET", p, h); }
  post(p: string, h: Handler) { return this.add("POST", p, h); }
  patch(p: string, h: Handler) { return this.add("PATCH", p, h); }
  delete(p: string, h: Handler) { return this.add("DELETE", p, h); }
  /** Catch-all for a prefix, used by the gateway's proxy. */
  all(prefix: string, h: Handler) {
    for (const m of ["GET", "POST", "PATCH", "PUT", "DELETE"]) this.routes.push({ method: m, pattern: `${prefix}*`, re: new RegExp(`^${prefix}`), keys: [], handler: h });
    return this;
  }
  match(method: string, path: string) {
    let methodMismatch = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      if (r.method !== method) { methodMismatch = true; continue; }
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = safeDecode(m[i + 1]!)));
      return { route: r, params };
    }
    return methodMismatch ? "METHOD" : null;
  }
}

/** decodeURIComponent throws on input like "%E0%A4%A"; a client mistake must be a 400, never a crash. */
function safeDecode(s: string): string {
  try { return decodeURIComponent(s); }
  catch { throw new HttpError(400, "bad_path", "malformed percent-encoding in URL"); }
}

export function sendJson(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (req.headers["content-length"] && Number(req.headers["content-length"]) > limit) throw new HttpError(413, "payload_too_large", `body over ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, "payload_too_large", `body over ${limit} bytes`);
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  if (!type.includes("application/json")) throw new HttpError(415, "unsupported_media_type", "expected application/json");
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "invalid_json", "body is not valid JSON"); }
}

export interface ServerOptions {
  service: string;
  port: number;
  router: Router;
  log: Logger;
  metrics: Registry;
  lifecycle: Lifecycle;
  maxBodyBytes?: number;
}

export function startHttpServer(o: ServerOptions): Promise<Server> {
  const duration = o.metrics.histogram("http_server_request_duration_seconds", "HTTP server latency by route and status");
  const inflight = o.metrics.gauge("http_server_requests_in_flight", "Requests being served");
  const limit = o.maxBodyBytes ?? 256 * 1024;

  const server = createServer((raw, res) => {
    const url = new URL(raw.url ?? "/", "http://local");
    const path = url.pathname;
    // Continue the caller's trace, or start one at the edge.
    const ctx = childOf(parseTraceparent(raw.headers.traceparent as string | undefined));
    // Defence in depth: whatever happens inside handle(), it must never become an
    // unhandled rejection (which shuts the process down). One bad request = one error response.
    runWithContext(ctx, () => handle(raw, res, url, path).catch(err => {
      o.log.error("request handler escaped its error handling", { err, path });
      if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
      else res.destroy();
    }));
  });

  async function handle(raw: IncomingMessage, res: ServerResponse, url: URL, path: string) {
    const method = raw.method ?? "GET";
    const ctx = currentContext()!;
    res.setHeader("traceparent", toTraceparent(ctx));
    res.setHeader("x-request-id", ctx.traceId);

    if (path === "/healthz") return sendJson(res, 200, { ok: true });
    if (path === "/readyz") { const r = o.lifecycle.readiness(); return sendJson(res, r.ready ? 200 : 503, r); }
    if (path === "/metrics") { res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }); return res.end(o.metrics.render()); }

    let found: ReturnType<Router["match"]> = null;
    let route = "bad_path";
    const stop = duration.startTimer({ method });
    inflight.inc();
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableFinished) ac.abort(new Error("client disconnected")); });
    try {
      found = o.router.match(method, path); // inside the try: a malformed path is a 400, not a crash
      route = found && found !== "METHOD" ? found.route.pattern : found === "METHOD" ? "method_not_allowed" : "not_found";
      if (found === null) throw new HttpError(404, "not_found", `no route for ${method} ${path}`);
      if (found === "METHOD") throw new HttpError(405, "method_not_allowed", `${method} not allowed on ${path}`);
      const req: Req = {
        method, path, route, params: found.params, query: url.searchParams, headers: raw.headers, raw, signal: ac.signal,
        body: async <S extends ZodTypeAny>(schema: S) => schema.parse(await readBody(raw, limit)) as z.output<S>,
      };
      await found.route.handler(req, res);
    } catch (err) {
      if (res.headersSent) { o.log.warn("error after headers sent", { err, path }); res.destroy(); }
      else if (err instanceof HttpError) sendJson(res, err.status, { error: { code: err.code, message: err.message, details: err.details } });
      else if (err instanceof ZodError) sendJson(res, 400, { error: { code: "validation_failed", message: "request validation failed", details: err.issues } });
      else { o.log.error("unhandled request error", { err, method, path }); sendJson(res, 500, { error: { code: "internal", message: "internal error" } }); }
    } finally {
      inflight.dec();
      const secs = stop({ route, status: res.statusCode });
      if (secs > 1) o.log.warn("slow request", { method, path, status: res.statusCode, ms: Math.round(secs * 1000) });
    }
  }

  // Slow-client protection and keep-alive tuning. keepAliveTimeout must be longer
  // than the load balancer's idle timeout, or the LB reuses a socket we just closed (random 502s).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, () => {
      o.log.info("http listening", { port: o.port });
      o.lifecycle.onShutdown(`http:${o.port}`, () => new Promise<void>(r => {
        server.close(() => r());           // stop accepting, wait for in-flight requests
        server.closeIdleConnections();     // don't wait on idle keep-alive sockets
        setTimeout(() => server.closeAllConnections(), 5_000).unref(); // SSE streams never end on their own
      }));
      resolve(server);
    });
  });
}
