# 4. Latency and performance

## Measure percentiles, never averages

An average of 50 ms can hide a p99 of 2 s. At scale the tail **is** the user experience: a page that makes 20 backend calls hits the p99 on most page loads (1 − 0.99²⁰ ≈ 18%).

- Every HTTP route records a histogram: `http_server_request_duration_seconds{method, route, status}` (`src/platform/http.ts`).
- `src/platform/metrics.ts` implements histograms and computes quantiles **exactly like PromQL's `histogram_quantile()`** (linear interpolation inside a bucket). Read it once and you understand what Prometheus does.
- Timers use `performance.now()` (monotonic), never `Date.now()` (the wall clock can jump).

## End-to-end latency, measured

`npx tsx scripts/loadgen.ts --rate 5000 --seconds 20 --devices 50000 --verify`, with 9 services as separate processes on real Kafka:

| Percentile | Device timestamp → clean record consumed |
|---|---|
| p50 | 73 ms |
| p95 | 212 ms |
| p99 | 243 ms |

Where those milliseconds go: the bridge batch window (≤10 ms) → Kafka produce with `acks=all` → normaliser fetch → its batch → produce to `telemetry.clean` → loadgen fetch. Kafka consumers fetch in batches with a small wait (`fetch.max.wait`), which is a **throughput-for-latency trade-off** you can tune.

## Batching: the biggest lever

`npx tsx scripts/bench/batching.ts` inserts 20,000 rows into Postgres with different batch sizes:

| Batch size | Rows/s |
|---|---|
| 1 | 689 |
| 10 | 6,299 |
| 100 | 27,289 |
| 1,000 | 70,364 |
| 5,000 | 81,343 |

Each statement pays one network round trip and one commit (an fsync). Batching amortises both. The curve flattens after ~1,000: per-row work dominates, and big batches mean big transactions and more work to redo when one fails. That's why `SINK_BATCH_SIZE` defaults to 1,000.

The same idea is used at every layer: the bridge batches Kafka produces, the normaliser consumes and publishes in batches, and the sink inserts with `unnest()` arrays (one statement, 8 parameters, any number of rows).

## Caching

`src/platform/cache.ts`, used by `GET /api/stores/:id/stats` in `src/services/query-api/service.ts`.

- **Cache-aside with TTL:** look in the cache; on a miss, load and store with an expiry.
- **Bounded (LRU):** an unbounded cache keyed by user input is a memory leak.
- **Single-flight on miss:** an expiring hot key causes one reload, not a stampede.
- **HTTP caching:** `Cache-Control: max-age=10` and `x-cache: HIT|MISS`; the gateway serves static files with `ETag` and returns `304` when unchanged.

**Know what not to cache:** the command status (the user just acted and expects to see it), or anything where serving stale data is wrong.

## Timeouts everywhere

`src/platform/resilience/timeout.ts`. Every network call needs a deadline. Without one, a slow dependency makes requests pile up until sockets or memory run out, and the slowness **spreads upstream**. That's how one sick service takes down a whole system.

Layers in this project:
- gateway → upstream: `UPSTREAM_TIMEOUT_MS` (3 s) until response headers (`src/services/gateway/service.ts`)
- query-api → edge status: 500 ms, and on failure the last good value is shown
- Postgres: `statement_timeout` (server-side) and `connectionTimeoutMillis` (waiting for a pooled connection is also a wait)
- the HTTP server's own `requestTimeout` / `headersTimeout`

Pass the `AbortSignal` down (fetch, timers and pg accept one), so the work actually **stops** instead of running on after the caller has given up.

## Retries: only safe ones, with jitter

`src/platform/resilience/retry.ts`

- **Exponential backoff with full jitter:** `delay = random(0, min(cap, base × 2^attempt))`. Without jitter, 1,000 clients retry in synchronised waves and knock the recovering service over again (thundering herd).
- **Only retry idempotent operations.** The gateway retries `GET`, and `POST` **only if it carries an `Idempotency-Key`**: that header turns an unsafe request into a safe one.
- **Only retry transient errors:** timeouts, 502/503/504, connection refused. Never 400 or 422.
- **Retry budgets:** with 3 layers each retrying 3 times, one failure becomes 27 calls. Retry at one layer (here, the gateway) and fail fast elsewhere.

## Circuit breakers

`src/platform/resilience/circuitBreaker.ts`: CLOSED → (failure rate ≥ 50% over the last 20 calls) → OPEN (fail immediately for 5 s) → HALF_OPEN (one probe) → CLOSED or OPEN.

**Measured** (`scripts/chaos.sh upstream`, query-api killed):

```
GET /api/snapshot -> 502 in 0.035s     (retries, then fail)
GET /api/snapshot -> 502 in 0.224s
GET /api/snapshot -> 502 in 0.127s
GET /api/snapshot -> 502 in 0.159s
GET /api/snapshot -> 503 in 0.002s     ← breaker open: fail fast, no load on the dead service
...
(restart) -> 200 in 0.026s             ← half-open probe succeeded, closed again
```

4xx responses don't count as failures (`isFailure`): a client's bad request says nothing about the upstream's health.

## Load shedding and rate limiting

At the gateway, before any work is done:
- **Rate limit per client** (`src/platform/rateLimit.ts`, token bucket: burst 100, 50/s sustained). Measured: 300 parallel requests → 128 allowed, 172 rejected with `429` + `Retry-After`.
- **Load shedding:** at most 500 requests in flight; the next gets `503` immediately. When overloaded, serving some requests fast beats serving all of them slowly (queues grow, every request times out, and the system does work nobody is waiting for).

The per-process limiter is honest about its limit: with N gateway replicas the real limit is N×. A global limit needs a shared store (a Redis Lua script running the same token math atomically).

## Data-shape latency wins

- **Keyset pagination** instead of `OFFSET` (chapter 6): page 1,000 costs the same as page 1.
- **Rollups:** a 7-day chart reads ~300 pre-aggregated points instead of ~300,000 raw rows (`/api/devices/:id/series` picks automatically).
- **SSE fan-out:** the snapshot is serialised **once per tick** and written to every client, not built per client.
- **Estimated counts:** `pg_class.reltuples` instead of `count(*)` on a huge table.

## Little's Law, the one formula worth knowing

`concurrency = throughput × latency`. At 1,000 requests/s and 200 ms latency you have 200 requests in flight. If latency jumps to 2 s, you need 2,000 in flight: pools, sockets and memory hit their limits, and the system tips over. That's why timeouts, shedding and breakers matter: they keep latency, and therefore concurrency, bounded.
