# 3. HTTP framework: `src/platform/http.ts`

Every service with an HTTP API uses this file: the gateway, the command API, the query API and the edge. It's about 170 lines on top of Node's built-in `node:http`, doing what Express or Fastify do for you. Writing it once shows what those frameworks hide.

The Defrost request has left the gateway and arrives at the command API. This file receives it first.

**A security bug was found and fixed while writing this chapter**: one request with a malformed URL could crash the whole process. It's explained at lines 65–69 and 108–120.

## Errors as data (lines 14–16)

```ts
14 export class HttpError extends Error {
15   constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
16 }
```

- **Beginner:** an error that knows which HTTP status to send (404, 409, …), a short machine-readable `code`, a human `message`, and optional `details`.
- **Staff:** handlers just `throw new HttpError(404, "device_not_found", "...")`, and one place (line 150) turns every error into the same JSON shape: `{ error: { code, message, details } }`. Clients branch on `code` (stable), never on `message` (it can change). One consistent error shape across nine services is a sign of a mature API. RFC 9457 ("Problem Details") standardises the same idea.

## The request object (lines 18–30)

```ts
18 export interface Req {
19   method: string;  20   path: string;  21   route: string;
22   params: Record<string, string>;
23   query: URLSearchParams;
27   body<S extends ZodTypeAny>(schema: S): Promise<z.output<S>>;
28   signal: AbortSignal;
29 }
30 export type Handler = (req: Req, res: ServerResponse) => unknown;
```

- **Beginner:** the information each handler gets about a request: method, path, URL parameters like `:id`, the query string, the body and a cancel signal.
- **Staff:**
  - `route` is the **pattern** (`/api/devices/:id`), not the actual path. Metrics use it as a label. Using the real path would create one time series per device id: the classic **high-cardinality** mistake that blows up Prometheus.
  - `body(schema)` makes validation part of reading. There's no way to get the body *without* validating it, so unvalidated input can't slip through. TypeScript infers the result type from the zod schema (`z.output<S>`), so validation and types can never drift apart.
  - `signal` aborts when the client disconnects, so handlers can stop expensive work (the CSV export uses it).

## The router (lines 34–63)

```ts
36 private add(method: string, pattern: string, handler: Handler) {
37   const keys: string[] = [];
38   const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return "([^/]+)"; }) + "/?$");
39   this.routes.push({ method, pattern, re, keys, handler });
40   return this;
41 }
```

- **Beginner:** turns a pattern like `/api/devices/:id` into a regular expression `^/api/devices/([^/]+)/?$` and remembers that the captured part is called `id`.
- **Staff:** `([^/]+)` means "one path segment": `:id` can't swallow `/history`. `/?$` allows an optional trailing slash. `return this` allows chaining (`.get(...).post(...)`). Express's `path-to-regexp` does the same. The patterns are compiled **once at startup**, not per request.

```ts
51 match(method: string, path: string) {
52   let methodMismatch = false;
53   for (const r of this.routes) {
54     const m = r.re.exec(path);
55     if (!m) continue;
56     if (r.method !== method) { methodMismatch = true; continue; }
58     r.keys.forEach((k, i) => (params[k] = safeDecode(m[i + 1]!)));
59     return { route: r, params };
60   }
61   return methodMismatch ? "METHOD" : null;
```

- **Beginner:** finds the first route whose pattern matches the path and whose method matches. If the path matched but the method didn't, it reports that separately.
- **Staff:**
  - Distinguishing "no such path" (`404`) from "wrong method" (`405 Method Not Allowed`) is correct HTTP, and it helps API users debug.
  - It's a linear scan: fine for 10 routes. Fastify uses a radix tree, which matters with hundreds of routes.
  - **First match wins**, so more specific routes must be registered before general ones.

```ts
65 /** decodeURIComponent throws on input like "%E0%A4%A"; a client mistake must be a 400, never a crash. */
66 function safeDecode(s: string): string {
67   try { return decodeURIComponent(s); }
68   catch { throw new HttpError(400, "bad_path", "malformed percent-encoding in URL"); }
69 }
```

- **Beginner:** turns `%20` back into a space. If the encoding is broken, answer "bad request" instead of failing.
- **Staff:** **this was a denial-of-service bug.** The original line 58 called `decodeURIComponent` directly. It throws `URIError` on input like `%E0%A4%A`, and route matching ran **outside** the `try` block. The error escaped as an unhandled promise rejection, and the lifecycle shut the process down. Reproduced live: `curl "localhost:3000/api/devices/%E0%A4%A"` killed the server. The fix converts it to a `400`, and matching now runs inside the `try` (line 139). There's a regression test in `test/platform/observability.test.ts`. **Lesson:** any function that parses client input can throw; find them (`decodeURIComponent`, `JSON.parse`, `new URL`, `BigInt`) and make sure their errors become client errors.

## Sending JSON (lines 71–75)

```ts
72 const body = JSON.stringify(data);
73 res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
74 res.end(body);
```

- **Beginner:** turn the data into JSON text and send it with the right headers.
- **Staff:** `Buffer.byteLength(body)` gives the length in **bytes**, not characters. `"°C".length` is 2 characters but 3 bytes in UTF-8. A wrong `content-length` truncates or hangs responses, a nasty bug that only shows up with non-ASCII text. `...headers` comes last, so callers can add headers (`etag`, `retry-after`).

## Reading the body safely (lines 77–91)

```ts
79 if (req.headers["content-length"] && Number(req.headers["content-length"]) > limit) throw new HttpError(413, ...);
82 for await (const c of req) {
83   size += (c as Buffer).length;
84   if (size > limit) throw new HttpError(413, ...);
85   chunks.push(c as Buffer);
86 }
88 if (!type.includes("application/json")) throw new HttpError(415, ...);
89 try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
90 catch { throw new HttpError(400, "invalid_json", "body is not valid JSON"); }
```

- **Beginner:** read the request body in pieces. Stop if it's too big (`413`), if it isn't JSON (`415`) or if it's broken JSON (`400`).
- **Staff:**
  - **Two size checks.** Line 79 rejects early using the declared length. Lines 83–84 count real bytes, because a client can lie in `Content-Length` or use chunked encoding with no length at all. Without a limit, one client can send 2 GB and exhaust the process's memory.
  - `for await` over the request stream reads it piece by piece; chunks are joined once at the end (`Buffer.concat`), not with repeated string `+=`.
  - `JSON.parse` throws on bad input; here it becomes a client error (the same lesson as `safeDecode`).
  - `JSON.parse` of a large body is **synchronous** and blocks the event loop. The 256 KB limit also keeps that cost bounded.

## The server (lines 103–120)

```ts
104 const duration = o.metrics.histogram("http_server_request_duration_seconds", "HTTP server latency by route and status");
105 const inflight = o.metrics.gauge("http_server_requests_in_flight", "Requests being served");
```

- **Beginner:** create two measurements: how long requests take, and how many are running right now.
- **Staff:** a histogram, never an average, so you can compute p50, p95 and p99 later (chapter 4 of the guide). In-flight requests are a leading indicator: they rise *before* latency does, when a dependency slows down (Little's Law).

```ts
108 const server = createServer((raw, res) => {
109   const url = new URL(raw.url ?? "/", "http://local");
112   const ctx = childOf(parseTraceparent(raw.headers.traceparent as string | undefined));
115   runWithContext(ctx, () => handle(raw, res, url, path).catch(err => {
116     o.log.error("request handler escaped its error handling", { err, path });
117     if (!res.headersSent) sendJson(res, 500, ...);
118     else res.destroy();
119   }));
120 });
```

- **Beginner:** for every request: parse the URL, continue the caller's trace (or start a new one), and run the handler. If anything goes wrong that wasn't handled, answer `500`.
- **Staff:**
  - `raw.url` is only the path (`/api/commands?x=1`); `new URL` needs a base to parse it, hence the dummy `http://local`.
  - Line 112: if the gateway sent a `traceparent`, this request becomes a **child span** of the same trace; otherwise it starts a new trace. That's how one trace id crosses services.
  - `runWithContext` puts the trace into AsyncLocalStorage, so every log line and every outgoing call inside this request sees it, through every `await`.
  - Lines 115–119 are the **second half of the security fix**: defence in depth. The original was `void handle(...)`: fire-and-forget, so any error that escaped `handle` became an unhandled rejection. Now a final `.catch` makes it impossible for a request to take down the process. Rule: **never `void` a promise that can reject**, unless you've handled the rejection inside it.

## Handling one request (lines 122–158)

```ts
125 res.setHeader("traceparent", toTraceparent(ctx));
126 res.setHeader("x-request-id", ctx.traceId);
```

- **Beginner:** put the trace id in the response headers.
- **Staff:** when a user reports "it failed", the `x-request-id` from their browser's network tab finds every log line, in every service, for that request. A cheap, high-value habit.

```ts
128 if (path === "/healthz") return sendJson(res, 200, { ok: true });
129 if (path === "/readyz") { const r = o.lifecycle.readiness(); return sendJson(res, r.ready ? 200 : 503, r); }
130 if (path === "/metrics") { res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }); return res.end(o.metrics.render()); }
```

- **Beginner:** three built-in endpoints: "am I alive?", "am I ready for traffic?", and the metrics.
- **Staff:**
  - **Liveness vs readiness is a classic interview question.** Liveness failing → the orchestrator *restarts* the container. Readiness failing → the load balancer *stops sending traffic*, with no restart. A service still loading its registry is alive but not ready. Mixing them up causes restart loops during slow startups.
  - Liveness stays trivial on purpose. If `/healthz` checked the database, a database outage would restart every service at once, which makes things worse.
  - These are handled **before** routing and without timing, so health checks don't skew latency metrics.
  - **Staff caveat:** the gateway exposes `/metrics` publicly too. In production, metrics and health go on a separate internal port or are blocked at the load balancer: they reveal internals.

```ts
132 let found: ReturnType<Router["match"]> = null;
133 let route = "bad_path";
134 const stop = duration.startTimer({ method });
135 inflight.inc();
136 const ac = new AbortController();
137 res.on("close", () => { if (!res.writableFinished) ac.abort(new Error("client disconnected")); });
```

- **Beginner:** start the timer, count this request as in flight, and prepare a signal that fires if the client hangs up before the response is finished.
- **Staff:** `"close"` fires in both cases, finished or aborted; `writableFinished` tells them apart. That gives handlers a cancel signal (Express doesn't give you this by default). The `route` label is set **later** (line 155), once matching has succeeded, so a malformed path is counted under `bad_path` instead of crashing or inventing a label.

```ts
138 try {
139   found = o.router.match(method, path);
141   if (found === null) throw new HttpError(404, ...);
142   if (found === "METHOD") throw new HttpError(405, ...);
143   const req: Req = { method, path, route, params: found.params, query: url.searchParams, headers: raw.headers, raw, signal: ac.signal,
145     body: async (schema) => schema.parse(await readBody(raw, limit)),
146   };
147   await found.route.handler(req, res);
```

- **Beginner:** find the route, build the request object and run the handler.
- **Staff:** `body` is **lazy**: it only reads the stream when the handler asks for it. Routes that ignore the body (GETs) never pay for reading it. `schema.parse` throws `ZodError` on invalid input, and line 151 turns that into a `400` with details. Every `throw` inside a handler, sync or async, lands in this `catch` thanks to `await`.

```ts
148 } catch (err) {
149   if (res.headersSent) { o.log.warn("error after headers sent", { err, path }); res.destroy(); }
150   else if (err instanceof HttpError) sendJson(res, err.status, { error: { code: err.code, message: err.message, details: err.details } });
151   else if (err instanceof ZodError) sendJson(res, 400, { error: { code: "validation_failed", ..., details: err.issues } });
152   else { o.log.error("unhandled request error", { err, method, path }); sendJson(res, 500, { error: { code: "internal", message: "internal error" } }); }
```

- **Beginner:** turn every kind of error into the right response: our own `HttpError`s, validation errors, and anything unexpected (`500`).
- **Staff:**
  - Line 149: if part of the response was already sent (a stream failing halfway through a CSV), you can't send a JSON error any more; the only honest thing is to cut the connection, so the client sees an incomplete download rather than a "successful" broken file.
  - Line 152: unexpected errors are **logged with details but answered with a generic message**. Never send stack traces or SQL errors to clients: they leak internals and help attackers. The `x-request-id` header links the user's failure to the full log line.
  - Only *unexpected* errors are logged at `error` level. A `404` isn't an incident; logging it as an error creates noise that hides real problems.

```ts
153 } finally {
154   inflight.dec();
155   const secs = stop({ route, status: res.statusCode });
156   if (secs > 1) o.log.warn("slow request", { method, path, status: res.statusCode, ms: Math.round(secs * 1000) });
```

- **Beginner:** however the request ended, count it as finished, record how long it took, and log a warning if it took more than a second.
- **Staff:** `finally` guarantees the in-flight gauge goes back down. A missed `dec()` leaks and the gauge climbs forever. The status code is a label, so you can see the p99 of *errors* separately (slow failures often mean timeouts). The slow-request log gives you concrete examples to investigate behind a bad percentile.

## Server timeouts (lines 160–164)

```ts
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;
```

- **Beginner:** how long to keep idle connections open, and how long a client may take to send its request.
- **Staff:**
  - `keepAliveTimeout` must be **longer than the load balancer's idle timeout** (AWS ALB defaults to 60 s). If Node closes an idle connection first, the load balancer may send the next request into a closed socket and return a random `502`. This exact bug shows up in many production post-mortems.
  - `headersTimeout` must be larger than `keepAliveTimeout` (a Node requirement).
  - `requestTimeout` stops **slow-loris** attacks, where a client sends one byte every few seconds to hold connections open forever.

## Graceful close (lines 166–178)

```ts
o.lifecycle.onShutdown(`http:${o.port}`, () => new Promise<void>(r => {
  server.close(() => r());
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 5_000).unref();
}));
```

- **Beginner:** on shutdown, stop accepting new connections, finish the requests in progress, and after 5 seconds force-close what's left.
- **Staff:** `server.close()` alone waits for **every** connection to end, including idle keep-alive sockets and SSE streams, which never end on their own. Shutdown would hang until the orchestrator kills the process with `SIGKILL`. `closeIdleConnections()` releases idle sockets at once; `closeAllConnections()` is the deadline. `.unref()` lets the process exit without waiting for that timer.

## What a staff engineer would add

| Missing | Why |
|---|---|
| Ops endpoints on a separate internal port | Don't expose `/metrics` publicly |
| Response compression (gzip/brotli) for large JSON | Less bandwidth for the snapshot and history |
| Request ID accepted from trusted upstreams only | Same trust rule as `X-Forwarded-For` |
| An OpenAPI spec generated from the zod schemas | Client types and docs from one source; prevents frontend/backend drift |
