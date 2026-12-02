# 2. Node.js fundamentals

The basics every senior Node engineer must explain clearly, each shown in this codebase.

## The event loop in one picture

```
           ┌──────────────── one thread runs ALL your JavaScript ────────────────┐
 timers ─▶ │ setTimeout/setInterval callbacks                                      │
 I/O    ─▶ │ socket data, file reads, DB responses (done by the OS / libuv pool)   │
 check  ─▶ │ setImmediate callbacks                                                │
           │ + after every callback: process.nextTick queue, then promise jobs     │
           └───────────────────────────────────────────────────────────────────────┘
```

- **I/O is concurrent, JavaScript is not.** Node can have 10,000 sockets waiting at once (the OS waits for them), but only one callback runs at a time.
- **Anything slow and synchronous blocks everyone.** A 200 ms `JSON.parse` or loop means every request on that process waits 200 ms.
- **Measure it:** every service exports `nodejs_eventloop_delay_p99_seconds` and `nodejs_eventloop_utilization` at `/metrics` (`src/platform/metrics.ts`, `registerProcessMetrics`).

**Try it:** `npx tsx scripts/bench/eventLoop.ts`. Scoring 50,000 devices on the main thread made a 2 ms timer fire **455 ms late**.

## async/await and promises

- `await` doesn't block the thread; it pauses *this function* and lets the loop run other work.
- **Sequential vs parallel:** `for (...) await x()` runs one at a time. `await Promise.all(list.map(x))` runs all at once, which is fast but unbounded (see the semaphore in chapter 3).
- **Never leave a promise floating** unless you mean it. Mark intentional fire-and-forget with `void promise` and handle its errors inside. Example: `void loop()` in `src/services/outbox-relay/service.ts`, whose loop catches its own errors.

## Errors that kill processes

| Situation | What Node does | How this code handles it |
|---|---|---|
| `throw` inside an `async` function nobody awaits | `unhandledRejection` → by default the process exits | `Lifecycle.installSignalHandlers` logs it and shuts down gracefully with exit code 1 |
| `'error'` event with no listener on an EventEmitter | Thrown as an uncaught exception | Listeners on every long-lived emitter: pg pool, LISTEN client, Kafka consumer `CRASH` |
| Error inside an HTTP handler | Would crash or hang the request | `src/platform/http.ts` maps it: `HttpError` → its status, `ZodError` → 400, else 500 + log |

**A real bug from this project:** during the database-outage chaos test, the outbox relay died with `uncaught exception: Connection terminated unexpectedly`. node-postgres only listens for errors on **idle** pooled connections. A connection that was **checked out** mid-transaction emitted `'error'` with no listener. The fix is `checkout()` in `src/platform/db/pool.ts`: listen while checked out, and destroy broken connections on release. Lesson: *crash-only design is right for unknown states, but expected failures (the DB restarting) must be handled.*

## Streams and backpressure

**Backpressure** means the consumer tells the producer "slow down". Without it, a fast producer fills memory.

- `res.write(chunk)` returns `false` when the socket's buffer is full. You must then wait for `'drain'`.
- See the CSV export in `src/services/query-api/service.ts`:

```ts
if (!res.write(text)) await Promise.race([once(res, "drain"), once(res, "close")]);
```

Combined with a Postgres server-side cursor (`exportRows` in `src/data/pg/telemetry.ts`), this exports **any number of rows with constant memory**: the DB is read only as fast as the client downloads.

Other backpressure in this system:
- **Kafka consumers:** a handler that doesn't return means no new fetches. If Postgres is slow, `telemetry-store` slows down and lag grows *in Kafka*, which is designed to hold it.
- **Batcher `maxPending`** (`src/platform/concurrency/batcher.ts`): callers wait when too much is buffered.
- **SSE:** slow dashboard clients are disconnected if their buffer passes 1 MB, instead of buffering forever.

## AsyncLocalStorage: context without passing it around

`src/platform/context.ts` stores the current trace in `AsyncLocalStorage`. It follows the request across every `await`, timer and callback. So:
- every log line automatically gets `traceId` (`src/platform/log.ts`);
- every outgoing HTTP call and Kafka message carries a `traceparent` header (W3C Trace Context, the same header OpenTelemetry uses);
- every incoming request or message continues that trace.

**Try it:** send a command from the dashboard. The toast shows the trace id. Then:

```bash
grep -h <traceId> .local/logs/*.log
```

## Graceful shutdown

`src/platform/lifecycle.ts`. On `SIGTERM` (what Kubernetes, ECS, Docker and systemd send):

1. readiness turns false → the load balancer stops sending traffic
2. short drain delay so that change propagates (5 s in production)
3. stop intake: close the HTTP listener, stop consumers (they leave the Kafka group **immediately**, so their partitions are reassigned without waiting for a timeout)
4. flush: the edge bridge sends its last batch, open DB work finishes
5. close connections, exit 0

Every shutdown hook has a timeout, so one stuck hook can't block the exit forever.

**Try it:** `scripts/run-services.sh stop`. Every service logs `"bye"` with exit code 0. Compare with `kill -9` in chapter 5: the group then waits for the session timeout.

## Configuration

`src/platform/config.ts`: everything from environment variables, validated with zod **at startup**. A typo in `BUS=kafak` stops the process immediately with a clear message, instead of failing hours later.

## HTTP server details people forget

From `src/platform/http.ts`:
- `keepAliveTimeout` (65 s) must be **longer than the load balancer's idle timeout**, or the LB reuses a socket Node just closed and you get random 502s.
- `headersTimeout` / `requestTimeout` protect against slow-loris clients.
- Body size limit (256 KB) → 413, so nobody can send you a 2 GB JSON body.
- `req.signal` aborts when the client disconnects, so handlers can stop work nobody will read.
- `/healthz` (liveness), `/readyz` (readiness), `/metrics` (Prometheus) on every service.

## Worker threads (preview)

CPU-heavy work goes to `worker_threads` (`src/platform/concurrency/workerPool.ts`). It's covered properly in chapter 3, because the naive version made things *slower*.
