# 2. API gateway: `src/services/gateway/service.ts`

Every browser request reaches this service first. It's the system's **front door**: it protects everything behind it and makes failures predictable. Real-world equivalents are NGINX, Envoy, Kong and AWS API Gateway; writing one teaches what they do.

The Defrost click arrives here as `POST /api/commands` with an `Idempotency-Key` header.

## Allow-lists of headers (lines 18–21)

```ts
18 const FORWARD_REQ = ["content-type", "accept", "idempotency-key", "if-match", "if-none-match"];
19 const FORWARD_RES = ["content-type", "etag", "cache-control", "content-disposition", "retry-after", "idempotent-replayed", "x-cache"];
21 class UpstreamError extends Error { constructor(readonly status: number) { super(`upstream ${status}`); } }
```

- **Beginner:** lists of which headers get passed through to the services behind, and which get passed back to the browser. `UpstreamError` is a custom error type that remembers an HTTP status.
- **Staff:** **allow-list, not deny-list.** Forwarding every header would pass `Host`, `Connection`, cookies or internal headers by accident. Hop-by-hop headers (`Connection`, `Transfer-Encoding`) must never be forwarded at all. A custom error class lets later code branch on the error's *type* (`instanceof UpstreamError`) instead of parsing messages.

## Setup (lines 39–66)

```ts
42 const limiter = new TokenBucketLimiter(cfg.RATE_LIMIT_BURST, cfg.RATE_LIMIT_PER_SEC);
43 const shed = new Semaphore(500, 0); // queue of 0: if 500 requests are in flight, reject now
```

- **Beginner:** a rate limiter (each client may make 50 requests per second, with bursts up to 100) and a counter that allows at most 500 requests at once.
- **Staff:** two different protections:
  - **Rate limiting is per client.** It stops one client from using everyone's capacity.
  - **Load shedding is global.** It protects the *system*: past 500 in-flight requests, new ones get an instant `503` instead of waiting. A queue length of **0** is deliberate. Under overload, queued requests wait, time out on the client, and the server finishes work nobody is waiting for any more. Rejecting fast keeps latency bounded for the requests you *do* accept (see Little's Law in `docs/04-latency.md`).

```ts
47 const mkUpstream = (name: string, url: string) => ({
48   name, url,
49   breaker: new CircuitBreaker(name, {
50     windowSize: 20, minCalls: 5, failureRate: 0.5, openMs: 5_000,
51     isFailure: e => !(e instanceof UpstreamError && e.status < 500),
52     onStateChange: (from, to) => log.warn("circuit breaker state change", { upstream: name, from, to }),
```

- **Beginner:** each service behind the gateway gets a "circuit breaker". If at least half of the last 20 calls failed (and there were at least 5), the breaker "opens" and calls fail immediately for 5 seconds.
- **Staff:**
  - **One breaker per upstream**, so a dead `query-api` doesn't block commands to `command-api`. This is the **bulkhead** idea: failures stay in their compartment.
  - `minCalls: 5` stops a breaker from opening after one unlucky call.
  - Line 51 matters: a `404` or `400` is the *client's* fault, so it doesn't count against the upstream. Without it, one user hammering a bad URL could open the breaker for everyone.
  - Line 52: state changes are logged, because "the breaker opened" is exactly what on-call needs to see.

```ts
60 rt.metrics.gauge("gateway_breaker_open", "1 if the upstream's circuit is open", g => {
61   for (const u of Object.values(upstreams)) g.set(u.breaker.current === "CLOSED" ? 0 : 1, { upstream: u.name });
```

- **Beginner:** publishes a number (0 or 1) per upstream for monitoring.
- **Staff:** the gauge is computed **when Prometheus scrapes** (a collect callback), not on every request: zero cost on the hot path. Alert on it.

```ts
63 const pick = (path: string) =>
64   path.startsWith("/api/commands") || path.startsWith("/api/admin/") ? upstreams.command
65   : path.startsWith("/api/chaos") || path.startsWith("/api/edge/") ? upstreams.edge
66   : upstreams.query;
```

- **Beginner:** decides which service handles a URL. Commands and admin go to the command API, fault injection goes to the edge, everything else goes to the query API.
- **Staff:** this routing **is** the CQRS split from the outside: writes (`commands`, `admin`) and reads go to different services that scale independently. In NGINX or Envoy this is a route table in config.

## The request path (lines 68–94)

```ts
69 const streaming = req.path === "/api/stream" || req.path.endsWith(".csv");
```

- **Beginner:** remembers whether this request is a long-running stream (the live dashboard feed or a CSV download).
- **Staff:** streams need different rules: no timeout on the body, no retry, and they shouldn't hold a load-shedding slot for minutes. Getting this wrong is a classic gateway bug: a 3-second timeout that cuts every SSE connection, or a 2 GB export.

```ts
72 const forwarded = cfg.TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() : "";
73 const client = forwarded || req.raw.socket.remoteAddress || "unknown";
```

- **Beginner:** works out who the client is: their IP address. Behind a load balancer the real IP is in the `X-Forwarded-For` header; otherwise it's the TCP connection's address.
- **Staff:** **this was a security bug, found while writing this chapter.** The original code always trusted `X-Forwarded-For`. Any client could send a random value in that header with each request, get a fresh rate-limit bucket every time, and bypass rate limiting completely. The rule: only trust forwarding headers that **your own proxy** sets (it overwrites what the client sent). Now it's opt-in (`TRUST_PROXY=true`, behind a load balancer). Express has the same switch (`app.set("trust proxy", …)`), for the same reason.

```ts
75 if (req.path !== "/api/stream") {
76   const rl = limiter.take(client);
77   if (!rl.ok) {
78     rejected.inc({ reason: "rate_limited" });
79     return sendJson(res, 429, { error: {...} }, { "retry-after": String(Math.ceil(rl.retryAfterMs / 1000)) });
```

- **Beginner:** take a token from this client's bucket. If the bucket is empty, answer `429 Too Many Requests` and say how many seconds to wait.
- **Staff:** `Retry-After` turns "go away" into "come back in N seconds", so well-behaved clients back off instead of hammering. The SSE stream is excluded: it's one long request, not many. The counter (`rejected`, labelled by reason) is what tells you at 3 AM whether users are being throttled or the system is overloaded.

```ts
82 const release = streaming ? () => {} : shed.tryAcquire();
83 if (!release) { rejected.inc({ reason: "overloaded" }); return sendJson(res, 503, ...); }
```

- **Beginner:** try to get one of the 500 slots. If none is free, answer `503` right away.
- **Staff:** `tryAcquire` never waits; it returns `null` when full. Streams get a no-op release, so a few hundred dashboards can't exhaust the slots. The `release()` in `finally` (later) guarantees the slot comes back even when an error is thrown. Forgetting it is the classic semaphore leak, and the gateway slowly "fills up" until it rejects everything.

```ts
86 const up = pick(req.path);
87 const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readRaw(req);
```

- **Beginner:** choose the upstream, and read the request body into memory (GET requests have none).
- **Staff:** the body is **buffered** (up to 256 KB, see `readRaw` at the bottom) rather than streamed through. That's required for retries: a stream can only be read once, so you can't resend it. The size limit stops a client from making the gateway buffer gigabytes. Envoy makes the same trade-off: retries need a buffered body.

```ts
89 for (const h of FORWARD_REQ) if (req.headers[h]) headers[h] = String(req.headers[h]);
90 const ctx = currentContext()!;
91 headers.traceparent = toTraceparent({ traceId: ctx.traceId, spanId: newSpanId() });
92 headers["x-forwarded-for"] = client;
```

- **Beginner:** copy the allowed headers, add a trace header, and tell the next service who the real client is.
- **Staff:** line 91 is **distributed tracing**: same trace id, new span id for this network hop. `currentContext()` comes from AsyncLocalStorage (`src/platform/context.ts`), so the trace id is available here without being passed through every function. The `!` asserts the context exists; the HTTP layer always creates one per request.

```ts
93 const safeToRetry = req.method === "GET" || !!req.headers["idempotency-key"];
```

- **Beginner:** decide whether this request can be safely sent again if it fails.
- **Staff:** **the most important line in the file.** Retrying a `POST` without protection can run an action twice: two charges, two orders. `GET` is safe by definition. A `POST` **with an `Idempotency-Key`** is safe too, because the command API returns the original result for a repeated key (chapter 4). So the Defrost click, which carries a key, can be retried. That one header turns an unsafe operation into a safe one.

## One attempt (lines 96–115)

```ts
 97 const ac = new AbortController();
 98 const onClientGone = () => ac.abort(new Error("client disconnected"));
 99 req.signal.addEventListener("abort", onClientGone, { once: true });
101 const timer = streaming ? null : setTimeout(() => ac.abort(new TimeoutError(...)), cfg.UPSTREAM_TIMEOUT_MS);
```

- **Beginner:** set up a way to cancel the upstream call: if the browser goes away, or if the upstream takes longer than 3 seconds.
- **Staff:** **cancellation propagation.** If the user closes the tab, the gateway cancels its call to the upstream, so the upstream stops working for nobody. Without it, abandoned requests keep consuming capacity during an incident, exactly when you have none to spare. The timeout covers only "until response headers"; a streamed body may run as long as it needs. `{ once: true }` removes the listener after it fires.

```ts
104 const r = await fetch(url, { method: req.method, headers, body, signal: ac.signal, redirect: "manual" });
106 if (r.status >= 502 && r.status <= 504) { await r.body?.cancel(); throw new UpstreamError(r.status); }
```

- **Beginner:** make the call. If the upstream answers "bad gateway / unavailable / timeout", treat it as a failure.
- **Staff:**
  - `redirect: "manual"`: a gateway passes redirects to the browser rather than following them itself.
  - Only 502–504 become errors (they're retryable and count for the breaker). A `500` is passed through to the client: it usually means a bug, and retrying a bug just multiplies it.
  - `await r.body?.cancel()`: **always consume or cancel a fetch body**. An unread body keeps the connection out of the keep-alive pool, which leaks sockets under load.

```ts
110 throw ac.signal.aborted && ac.signal.reason instanceof TimeoutError ? ac.signal.reason : e;
111 } finally {
112   if (timer) clearTimeout(timer);
113   req.signal.removeEventListener("abort", onClientGone);
```

- **Beginner:** if the call was cancelled because of the timeout, report it as a timeout. Always clean up the timer and the listener.
- **Staff:** an aborted `fetch` throws a generic `AbortError`. Converting it back to `TimeoutError` lets the code below answer `504` (timeout) instead of `502`. The `finally` cleanup matters: every request adds a listener, and without removal you'd leak memory and get `MaxListenersExceededWarning`.

## Retry inside a breaker (lines 117–121)

```ts
117 const r = await up.breaker.exec(() => retry(once, {
118   retries: safeToRetry && !streaming ? 2 : 0, baseMs: 100, maxMs: 1_000,
119   isRetryable: e => !req.signal.aborted && (e instanceof TimeoutError || e instanceof UpstreamError || ...ECONNREFUSED),
```

- **Beginner:** try up to 3 times (the first try plus 2 retries) with growing random pauses, but only for safe requests and only for temporary errors. The whole thing goes through the circuit breaker.
- **Staff:**
  - **Order matters:** the breaker wraps the retries, so one user request counts as **one** call for the breaker, not three.
  - **Only transient errors** are retried: timeouts, 502–504, connection refused. Never a 400.
  - `!req.signal.aborted`: don't retry for a client that already left.
  - Pauses use **full jitter** (`src/platform/resilience/retry.ts`), so a thousand clients don't retry in sync.
  - **Retry budget:** only the gateway retries. If every layer retried 3 times, one failure deep in the stack would become 3 × 3 × 3 = 27 calls.

## Streaming the response back (lines 123–132)

```ts
125 res.writeHead(r.status, out);
126 if (!r.body) return res.end();
127 await new Promise<void>(resolve => {
128   const src = Readable.fromWeb(r.body as ...);
129   src.on("error", () => { res.destroy(); resolve(); });
130   res.on("close", () => { src.destroy(); resolve(); });
131   src.pipe(res);
```

- **Beginner:** send the upstream's status and headers to the browser, then pass the body through piece by piece as it arrives.
- **Staff:**
  - `fetch` returns a *web* stream; `Readable.fromWeb` converts it to a Node stream so `.pipe()` works.
  - `.pipe()` handles **backpressure**: if the browser reads slowly, it pauses reading from the upstream. The gateway's memory stays flat whether the body is 1 KB or a 2 GB CSV.
  - Line 130: if the browser disconnects, destroy the upstream stream too. Otherwise the upstream keeps sending into nothing.
  - The `await` keeps the load-shedding slot held until the response has finished, which is the correct accounting.

## Turning errors into HTTP (lines 133–141)

```ts
134 if (e instanceof BreakerOpenError) throw new HttpError(503, "upstream_unavailable", e.message);
135 if (e instanceof TimeoutError) throw new HttpError(504, "upstream_timeout", e.message);
136 if (e instanceof UpstreamError) throw new HttpError(e.status, "upstream_error", e.message);
137 if (req.signal.aborted) return;
138 throw new HttpError(502, "bad_gateway", "upstream unreachable");
139 } finally {
140   release();
```

- **Beginner:** turn each kind of failure into the right HTTP status code.
- **Staff:** the precise status helps both people and machines. `503` means "unavailable, retry later", `504` means "upstream too slow", `502` means "upstream broken or unreachable". Clients and load balancers act differently on each. If the client already left (line 137), there's nobody to answer. `finally { release() }` guarantees the slot is returned on every path.

## Static files (lines 161–171)

```ts
162 const rel = normalize(req.path === "/" ? "index.html" : req.path.slice(1));
163 if (rel.startsWith("..") || rel.includes("/")) throw new HttpError(404, "not_found", "not found");
167 const etag = `"${createHash("sha1").update(`${st.size}-${st.mtimeMs}`).digest("hex").slice(0, 16)}"`;
168 if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); return res.end(); }
169 res.writeHead(200, { "content-type": ..., etag, "cache-control": "no-cache" });
```

- **Beginner:** serve the dashboard's files. Refuse paths that try to climb out of the folder. Give each file a fingerprint (ETag); if the browser already has that version, answer `304 Not Modified` with no body.
- **Staff:**
  - Line 163 blocks **path traversal**: without it, `GET /../../etc/passwd` could read any file the process can read.
  - `no-cache` doesn't mean "don't cache". It means "cache, but ask me first". With the ETag, the check costs a tiny `304`.
  - For hashed build output (`app.3f9a1c.js`) you'd use `Cache-Control: max-age=31536000, immutable` and skip the check entirely. That's how React and Vite builds are served.
  - In production, static files usually come from a CDN, not the API gateway.

## What a staff engineer would add

| Missing | Why |
|---|---|
| Authentication (OIDC/JWT validation) and per-store authorisation | Anyone can send commands today |
| A global rate limit (Redis) | This limiter is per instance: N gateways = N× the limit |
| Request size and header limits per route | Uploads and JSON APIs need different limits |
| Security headers (CSP, HSTS, `X-Content-Type-Options`) | Defence in depth for the dashboard |
| Retry budget across all requests (e.g. at most 10% extra load) | Stops retry storms during a big incident |
