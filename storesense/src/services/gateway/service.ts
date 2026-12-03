import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { currentContext, newSpanId, toTraceparent } from "../../platform/context.js";
import { Semaphore } from "../../platform/concurrency/semaphore.js";
import { HttpError, Router, sendJson, type Req } from "../../platform/http.js";
import { TokenBucketLimiter } from "../../platform/rateLimit.js";
import { CircuitBreaker } from "../../platform/resilience/circuitBreaker.js";
import { BreakerOpenError, TimeoutError } from "../../platform/resilience/errors.js";
import { retry } from "../../platform/resilience/retry.js";
import type { Runtime, ServiceModule } from "../../runtime.js";

const PUBLIC = fileURLToPath(new URL("../../../public/", import.meta.url));
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const FORWARD_REQ = ["content-type", "accept", "idempotency-key", "if-match", "if-none-match"];
const FORWARD_RES = ["content-type", "etag", "cache-control", "content-disposition", "retry-after", "idempotent-replayed", "x-cache"];

class UpstreamError extends Error { constructor(readonly status: number) { super(`upstream ${status}`); } }

/**
 * The edge of the system: every browser request comes through here.
 *
 * Per request, in order:
 *  1. rate limit per client (token bucket) -> 429 + Retry-After
 *  2. load shedding (max in-flight) -> 503 immediately, instead of queueing
 *     until every request is slow (latency stays bounded under overload)
 *  3. route to an upstream service
 *  4. circuit breaker per upstream -> 503 fast when that service is down
 *  5. timeout until response headers
 *  6. retries with jittered backoff, ONLY for requests that are safe to
 *     repeat: GET, or a POST carrying an Idempotency-Key
 *  7. stream the response through (SSE and CSV exports never get buffered)
 */
export const gatewayService: ServiceModule = {
  name: "gateway",
  async start(rt: Runtime) {
    const cfg = rt.cfg;
    const log = rt.log.child({ component: "gateway" });
    const limiter = new TokenBucketLimiter(cfg.RATE_LIMIT_BURST, cfg.RATE_LIMIT_PER_SEC);
    const shed = new Semaphore(500, 0); // queue of 0: if 500 requests are in flight, reject now
    const rejected = rt.metrics.counter("gateway_rejected_total", "Requests rejected at the edge, by reason");
    const upstreamSecs = rt.metrics.histogram("gateway_upstream_duration_seconds", "Upstream latency until headers");

    const mkUpstream = (name: string, url: string) => ({
      name, url,
      breaker: new CircuitBreaker(name, {
        windowSize: 20, minCalls: 5, failureRate: 0.5, openMs: 5_000,
        isFailure: e => !(e instanceof UpstreamError && e.status < 500), // 4xx are the client's fault, not the upstream's
        onStateChange: (from, to) => log.warn("circuit breaker state change", { upstream: name, from, to }),
      }),
    });
    const upstreams = {
      query: mkUpstream("query-api", cfg.QUERY_API_URL),
      command: mkUpstream("command-api", cfg.COMMAND_API_URL),
      edge: mkUpstream("edge", cfg.EDGE_URL),
    };
    rt.metrics.gauge("gateway_breaker_open", "1 if the upstream's circuit is open", g => {
      for (const u of Object.values(upstreams)) g.set(u.breaker.current === "CLOSED" ? 0 : 1, { upstream: u.name });
    });
    const pick = (path: string) =>
      path.startsWith("/api/commands") || path.startsWith("/api/admin/") ? upstreams.command
      : path.startsWith("/api/chaos") || path.startsWith("/api/edge/") ? upstreams.edge
      : upstreams.query;

    async function proxy(req: Req, res: ServerResponse) {
      const streaming = req.path === "/api/stream" || req.path.endsWith(".csv");
      // Only trust X-Forwarded-For when a known proxy (our load balancer) sets it. Otherwise any
      // client can send a random value per request and get a fresh rate-limit bucket each time.
      const forwarded = cfg.TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() : "";
      const client = forwarded || req.raw.socket.remoteAddress || "unknown";

      if (req.path !== "/api/stream") {
        const rl = limiter.take(client);
        if (!rl.ok) {
          rejected.inc({ reason: "rate_limited" });
          return sendJson(res, 429, { error: { code: "rate_limited", message: "too many requests" } }, { "retry-after": String(Math.ceil(rl.retryAfterMs / 1000)) });
        }
      }
      const release = streaming ? () => {} : shed.tryAcquire();
      if (!release) { rejected.inc({ reason: "overloaded" }); return sendJson(res, 503, { error: { code: "overloaded", message: "try again shortly" } }, { "retry-after": "1" }); }

      try {
        const up = pick(req.path);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readRaw(req);
        const headers: Record<string, string> = {};
        for (const h of FORWARD_REQ) if (req.headers[h]) headers[h] = String(req.headers[h]);
        const ctx = currentContext()!;
        headers.traceparent = toTraceparent({ traceId: ctx.traceId, spanId: newSpanId() }); // child span for the hop
        headers["x-forwarded-for"] = client;
        const safeToRetry = req.method === "GET" || !!req.headers["idempotency-key"];
        const url = up.url + req.path + (req.query.size ? `?${req.query}` : "");

        const once = async () => {
          const ac = new AbortController();
          const onClientGone = () => ac.abort(new Error("client disconnected"));
          req.signal.addEventListener("abort", onClientGone, { once: true });
          // Timeout covers "until response headers". A streamed body (SSE, CSV) may then run as long as it needs.
          const timer = streaming ? null : setTimeout(() => ac.abort(new TimeoutError(`${up.name} timed out after ${cfg.UPSTREAM_TIMEOUT_MS} ms`)), cfg.UPSTREAM_TIMEOUT_MS);
          const stop = upstreamSecs.startTimer({ upstream: up.name });
          try {
            const r = await fetch(url, { method: req.method, headers, body, signal: ac.signal, redirect: "manual" });
            stop({ status: r.status });
            if (r.status >= 502 && r.status <= 504) { await r.body?.cancel(); throw new UpstreamError(r.status); }
            return r;
          } catch (e) {
            stop({ status: "error" });
            throw ac.signal.aborted && ac.signal.reason instanceof TimeoutError ? ac.signal.reason : e;
          } finally {
            if (timer) clearTimeout(timer);
            req.signal.removeEventListener("abort", onClientGone);
          }
        };

        const r = await up.breaker.exec(() => retry(once, {
          retries: safeToRetry && !streaming ? 2 : 0, baseMs: 100, maxMs: 1_000,
          isRetryable: e => !req.signal.aborted && (e instanceof TimeoutError || e instanceof UpstreamError || (e as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED"),
          onRetry: (err, attempt) => log.warn("retrying upstream", { upstream: up.name, attempt, err: String(err) }),
        }));

        const out: Record<string, string> = {};
        for (const h of FORWARD_RES) { const v = r.headers.get(h); if (v) out[h] = v; }
        res.writeHead(r.status, out);
        if (!r.body) return res.end();
        await new Promise<void>(resolve => {
          const src = Readable.fromWeb(r.body as import("node:stream/web").ReadableStream);
          src.on("error", () => { res.destroy(); resolve(); });
          res.on("close", () => { src.destroy(); resolve(); }); // client left: stop pulling from upstream
          src.pipe(res);
        });
      } catch (e) {
        if (e instanceof BreakerOpenError) throw new HttpError(503, "upstream_unavailable", e.message);
        if (e instanceof TimeoutError) throw new HttpError(504, "upstream_timeout", e.message);
        if (e instanceof UpstreamError) throw new HttpError(e.status, "upstream_error", e.message);
        if (req.signal.aborted) return;
        throw new HttpError(502, "bad_gateway", "upstream unreachable");
      } finally {
        release();
      }
    }

    const router = new Router().all("/api/", proxy).get("/", serveStatic).get("/:file", serveStatic);
    await rt.serveHttp("gateway", cfg.GATEWAY_PORT, router);
  },
};

async function readRaw(req: Req): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req.raw) {
    size += (c as Buffer).length;
    if (size > 256 * 1024) throw new HttpError(413, "payload_too_large", "body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Static files with ETag revalidation: the browser asks "changed?" and gets a tiny 304 when not. */
async function serveStatic(req: Req, res: ServerResponse) {
  const rel = normalize(req.path === "/" ? "index.html" : req.path.slice(1));
  if (rel.startsWith("..") || rel.includes("/")) throw new HttpError(404, "not_found", "not found");
  const file = join(PUBLIC, rel);
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, "not_found", "not found");
  const etag = `"${createHash("sha1").update(`${st.size}-${st.mtimeMs}`).digest("hex").slice(0, 16)}"`;
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); return res.end(); }
  res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream", etag, "cache-control": "no-cache" });
  res.end(await readFile(file));
}
