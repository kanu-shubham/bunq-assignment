# Learning path: Node.js backend from basics to staff level

Work through the levels in order. For each topic:
1. Read the file. The comment at the top explains the idea.
2. Run the demo or test.
3. Do the exercise.
4. Answer the interview question out loud.

| Level | Theme | You can say after it |
|---|---|---|
| 1 | Node.js runtime | "I know what blocks the event loop and how to avoid it." |
| 2 | A production HTTP service | "My services have validation, structured logs, health checks and graceful shutdown." |
| 3 | Data correctness | "I can make money movement correct under concurrency and retries." |
| 4 | Latency and resilience | "I design for p99 and for dependencies failing." |
| 5 | Distributed systems | "I know why the outbox exists and how to get exactly-once effects from at-least-once delivery." |
| 6 | Large-scale data | "I can process millions of rows in constant memory and paginate them fast." |
| 7 | Operating at scale | "I can load test, read percentiles, and do capacity math." |

---

## Level 1: The Node.js runtime

### 1.1 The event loop
**File:** `src/learn/01-event-loop.ts`
**Run:**
```bash
node src/learn/01-event-loop.ts
```
**Idea:** Node runs your JavaScript on one thread. While a function runs, nothing else can: no other request, no timer, no callback.

**Measured here:** 8 synchronous password hashes blocked the loop for **575 ms**. The async version uses libuv's thread pool and blocked it for **0 ms**.

**Know:**
- libuv's thread pool has 4 threads by default (`UV_THREADPOOL_SIZE`) and runs fs, crypto, zlib and `dns.lookup`.
- Network I/O doesn't use threads at all: it uses epoll or kqueue.

**Exercise:** add a fourth case doing `JSON.parse` on a 50 MB string. How long is the loop blocked?

**Interview:** *"Your Node API's p99 jumped but CPU is only 30%. Why?"*
One synchronous hot path (big JSON, a regex, a sync crypto call) blocks the loop, and every request queues behind it. Check event-loop lag (`nodejs_eventloop_lag_seconds` on `/metrics`) and move the work to a worker thread or the thread pool.

### 1.2 Promise concurrency
**File:** `src/learn/02-promise-concurrency.ts`

**Measured:** 20 calls of 100 ms each:

| Approach | Time |
|---|---|
| `await` in a loop | 2,008 ms |
| `Promise.all` | 101 ms (rejects on the first failure) |
| `Promise.allSettled` | 100 ms (keeps every result) |
| `mapLimit(5)` | 402 ms |

**Know:**
- Sequential `await` on independent calls is the most common Node performance bug.
- Unbounded `Promise.all` over 20,000 items exhausts sockets or gets you rate limited, so bound it: `mapLimit` in `src/lib/resilience/bulkhead.ts`.

**Exercise:** rewrite `mapLimit` with a semaphore class instead of workers.

### 1.3 Streams and backpressure
**Files:** `src/jobs/generate-transactions.ts`, `src/jobs/csv.ts`

**Idea:**
- `pipeline(Readable.from(generator), fileStream)` only produces a row when the file has room.
- `LineSplitter` keeps the half line at the end of each chunk, because chunks don't end on line boundaries.

**Interview:** *"What is backpressure?"*
A slow consumer telling a fast producer to pause. In Node, `write()` returns `false` and you wait for `'drain'`. `pipeline()` does this for you, and also destroys every stream if one fails.

### 1.4 Worker threads
**File:** `src/jobs/aggregate-parallel.ts`

**Measured:** aggregating 1M rows took 1,380 ms with 1 worker and 574 ms with 4.

**Know:**
- Workers have their own event loop and heap. Data is copied between threads (structured clone) unless you use `SharedArrayBuffer`.
- They're for CPU-bound work. I/O doesn't need them.

---

## Level 2: A production HTTP service

**Files:** `src/lib/http/server.ts`, `src/lib/config.ts`, `src/lib/logger.ts`, `src/lib/shutdown.ts`, `src/services/ledger/app.ts`

| Concern | How it's done here | Why |
|---|---|---|
| Validation | Fastify JSON schemas, compiled once | Reject bad input at the edge; fast |
| Errors | `AppError(status, code)` and one JSON error shape | Clients can rely on `error.code` |
| Config | Environment variables with defaults, read once | Twelve-factor; same image everywhere |
| Logs | pino JSON, the request id added automatically through `AsyncLocalStorage` | Search one request across all services |
| Health | `/health/live` (process up), `/health/ready` (dependencies OK, not shutting down) | Kubernetes restarts on live, routes on ready |
| Shutdown | SIGTERM: report not ready, `app.close()` drains in-flight requests, close pools, hard timeout | Deploys without dropped requests |
| Metrics | prom-client histograms per route | Percentiles, not averages |

**Exercise:** add a `GET /v1/accounts/:id/notifications` endpoint, gateway → ledger, with schema validation and a test.

**Interview:** *"What happens to in-flight requests during a deploy?"*
1. SIGTERM arrives.
2. Readiness returns 503, so the load balancer stops sending new requests.
3. The server stops accepting connections but finishes the open ones.
4. Pools close.
5. A hard timeout forces exit if something hangs.

---

## Level 3: Data correctness (where senior engineers are made)

### 3.1 Race conditions
**File:** `src/learn/03-race-conditions.ts` (needs Postgres)

**Measured:** 100 concurrent "withdraw 1" against a balance of 50:

| Technique | Succeeded | Final balance |
|---|---|---|
| Read-modify-write in JS | **100** (wrong) | 49 |
| Atomic `UPDATE ... WHERE balance > 0` | 50 | 0 |
| `SELECT ... FOR UPDATE` | 50 | 0 |
| Optimistic locking (version column + retry) | 50 | 0 |

**Know when to use which:**
- **Atomic statement:** the simplest choice, when the rule fits in one SQL statement.
- **Pessimistic locking:** when the decision spans several rows (our transfer).
- **Optimistic locking:** when conflicts are rare.

### 3.2 The transfer transaction
**File:** `src/services/ledger/service.ts`

Read it line by line. Every step defends against something:

1. **Idempotency lookup.** A retried request returns the stored result.
2. **`SELECT ... FOR UPDATE ORDER BY id`.** Locking in a fixed order prevents deadlocks. The test `opposite-direction transfers ... do not deadlock` runs 200 transfers in both directions at once.
3. **Validation** inside the lock, so the balance can't change between check and debit.
4. **Double-entry.** A debit row and a credit row always sum to 0, and the `CHECK (balance_cents >= 0)` constraint backs it up.
5. **Outbox row** in the same transaction (see Level 5).
6. **Unique violation on the idempotency key.** A concurrent duplicate committed first, so return its result. The test sends 20 concurrent duplicates: exactly 1 does the work.

The same key with a different body returns 409, because silently replaying a different request would hide a client bug.

**Interview:** *"Design an idempotent payments API."*
- The client sends an `Idempotency-Key`.
- The server stores key + request hash + result in the same transaction as the effect, protected by a unique constraint.
- A replay returns the stored result.
- A different body with the same key returns 409.
- Keys expire after N days.

### 3.3 Migrations
**File:** `src/scripts/migrate.ts`

`pg_advisory_lock` makes concurrent deploys queue up instead of applying the same migration twice.

**Exercise:** write migration 003 adding `accounts.status` without locking a big table. Add the column as nullable, backfill in batches, then add the constraint.

---

## Level 4: Latency and resilience

**Run the simulation first:**
```bash
node src/learn/04-tail-latency.ts
```

**Measured:** a backend that's slow 1% of the time:
- If a request fans out to 100 calls, **63%** of requests are slow, with a p99 of 299 ms.
- Hedging after 15 ms brings p99 down to **27 ms** for 1% extra calls.

| Pattern | File | One-line rule |
|---|---|---|
| Timeout | `src/lib/resilience/timeout.ts` | Every network call has one, and it cancels the work (AbortSignal) |
| Deadline propagation | `src/lib/context.ts`, `http/client.ts` | The gateway sets a 2 s budget; every hop gets only what's left (`x-request-deadline`) |
| Retry + full jitter | `src/lib/resilience/retry.ts` | Only for retryable errors on idempotent requests, never past the deadline |
| Circuit breaker | `src/lib/resilience/circuitBreaker.ts` | Stop calling a failing dependency; fail in microseconds instead of timing out |
| Bulkhead / load shedding | `src/lib/resilience/bulkhead.ts`, gateway `maxInFlight` | Reject excess work fast so the accepted work stays fast |
| Cache-aside + singleflight | `src/lib/cache.ts`, `singleflight.ts` | TTL jitter, one load per key on a miss, Redis down means go to the source |
| Hedged requests | `src/lib/resilience/hedge.ts` | Duplicate slow idempotent reads; take the first answer |
| Rate limiting | `src/lib/rateLimit.ts` | Token bucket in Redis via Lua: atomic, shared, uses Redis's clock |

**Order matters.** In `ServiceClient` it's breaker → retry → timeout. Each attempt gets its own timeout, and an open breaker is never retried. That's bug 1 in the README.

**Exercise:** make the overview endpoint use `hedged()` for the account call. Prove with a fake slow ledger that p99 drops.

**Interview:** *"A downstream service is slow. What happens to your service, and what do you do?"*
- Without protection, requests pile up waiting, memory and sockets grow, latency rises everywhere, and retries make it worse (a retry storm).
- With protection:
  - timeouts plus a deadline budget,
  - a circuit breaker to fail fast,
  - load shedding to keep the accepted work fast,
  - jittered retries only within the budget,
  - serving stale cached data where that's acceptable.

---

## Level 5: Distributed systems

### 5.1 The dual-write problem and the transactional outbox
**Files:** `src/services/ledger/service.ts` (writes the outbox), `src/services/outbox-relay/relay.ts`

"Commit to Postgres, then publish to Kafka" breaks if the process dies in between: the money moved and nobody was told. The outbox row commits with the money. The relay publishes it afterwards and marks it published only after Kafka acknowledges.

- **`FOR UPDATE SKIP LOCKED`:** several relays share the work without blocking each other. The test has 4 relays publish 1,000 events exactly once.
- **`LISTEN/NOTIFY`:** the relay wakes within milliseconds of an insert instead of waiting for the next poll.

### 5.2 At-least-once delivery, exactly-once effect
**File:** `src/services/notifier/notifier.ts`

The relay can publish twice: it crashes after Kafka confirmed but before marking the row. Kafka can also redeliver after a rebalance. The notifier inserts `(consumer, eventId)` into `processed_events` **in the same transaction** as its side effect, so a duplicate becomes a no-op. The end-to-end test publishes the same event twice through real Kafka and gets `processed`, then `duplicate`.

**Interview:** *"Does Kafka give exactly-once?"*
Inside Kafka, with transactions, yes. Across Kafka and your database, no. You get at-least-once delivery, and you make the effect idempotent with a dedupe table or naturally idempotent writes.

### 5.3 Retries and dead letters
Temporary failures are retried with backoff. A message that still fails, or can't be parsed, goes to `ledger.transfers.dlq` with `dlq-reason` and `dlq-source` headers, and the consumer moves on. A poison message must never block a partition.

### 5.4 Partitions, ordering and fan-out
**Files:** `src/scripts/create-topics.ts`, the consumers' `main.ts`

- **Ordering:** events are keyed by account, so one account's events stay in order on one partition.
- **Parallelism:** 6 partitions means up to 6 consumers per group. `partitionsConsumedConcurrently: 3` processes several partitions at once, but each one in order.
- **Fan-out:** the `notifier` and `risk` consumer groups each receive every event.

### 5.5 Shared state across instances
- **Rate limiting:** a Lua script in Redis. Atomic, so there's no race between gateway instances. It uses Redis's `TIME`, so clock skew between servers doesn't matter. The test has 2 "instances" share one capacity of 10.
- **Velocity check:** a sorted set per account (`src/services/risk/risk.ts`). The eventId is the member, so replays don't double count. `SET NX` gives one alert per window.
- **Consistent hashing** (`src/lib/consistentHash.ts`): adding a 5th node moves about 20% of keys, against about 80% with `hash % N`. Both are measured in a test.

### 5.6 Choosing service boundaries
The ledger owns accounts *and* transfers because a transfer must change two balances atomically. Splitting accounts and transfers into separate services would turn one database transaction into a saga. **Draw boundaries around consistency requirements, not around nouns.**

**Exercise:** add a `fees` service that consumes `transfer.completed` and charges 0.1%. Where does the money movement happen? (It has to go back through the ledger, with an idempotency key derived from the eventId.)

---

## Level 6: Large-scale data

| Job | File | Lesson |
|---|---|---|
| Generate 1M rows | `src/jobs/generate-transactions.ts` | Backpressure: 1.7 s with flat memory |
| Bulk import | `src/jobs/import-transactions.ts` | Stream → validate → `COPY`: 88k rows/s. Bad rows go to a rejects file. Index after loading |
| Parallel aggregate | `src/jobs/aggregate-parallel.ts` | Split the file at newline boundaries; map-reduce across worker threads |
| Pagination | `src/jobs/pagination-bench.ts` | At depth 900k, `OFFSET` takes 60 ms and keyset 0.4 ms |

**Lesson from bug 3:** batch jobs and APIs need different timeouts, connection settings and priorities. Run them as separate processes with separate settings.

**Exercise:** add a daily summary table filled by `INSERT ... SELECT ... GROUP BY` over the imported data, in batches by date. Then make the API read the summary instead of scanning.

**Interview:** *"How would you serve a transaction history over 2 billion rows?"*
- Keyset pagination on `(account_id, booked_at, id)`.
- Partition the table by month so old partitions can be archived.
- Read replicas for history.
- Precomputed aggregates for totals.
- Never `OFFSET`, never `COUNT(*)` on every request.

---

## Level 7: Operating at scale

### Load test
```bash
npm run start:all
```
```bash
node bench/load.ts 50 15
```
Measured: **1,501 requests/s**, with p99 of 68 to 105 ms depending on the endpoint. Then check consistency: the total balance didn't change, nothing went negative, entries sum to 0, and the outbox fully drained.

### Capacity math to know by heart
- **Postgres connections:** pool size × instances < `max_connections`. With a pool of 20 and 10 ledger instances, you need 200 plus headroom. Beyond that, put PgBouncer in front.
- **Throughput per connection:** Little's law, L = λ × W. 1,500 requests/s at 40 ms average needs about 60 requests in flight. That's how you size pools and `maxInFlight`.
- **Kafka:** consumers per group ≤ partitions, so choose partitions for peak load.

### Scaling each service

| Service | How it scales |
|---|---|
| gateway, ledger | Stateless: add instances behind a load balancer |
| ledger, after that | The database is the bottleneck: tune queries, replicas for reads, then shard by account using consistent hashing |
| notifier, risk | Add consumers, up to the partition count |
| relay | Several for availability (SKIP LOCKED). Strict per-key order needs one active relay or a key-partitioned outbox |

### What to watch
- p99 per route (`http_server_duration_seconds`)
- event-loop lag
- the pool's waiting count
- consumer lag
- DLQ growth
- `circuit_breaker_open`

---

## How to present this project

**CV line:** Built a production-style payments platform in Node.js and TypeScript with five microservices, Postgres, Redis and Kafka:
- idempotent double-entry ledger, safe under concurrency (verified with 300 concurrent transfers);
- transactional outbox with idempotent Kafka consumers and a DLQ;
- distributed rate limiting, circuit breakers, deadline propagation and load shedding;
- streaming import of 1M rows via Postgres `COPY`;
- load tested at 1,500 requests/s with p99 around 100 ms.

**Two-minute story:** walk the architecture diagram in the README from left to right. Then tell one of the four bugs from the README and how a test caught it. Interviewers remember a real bug story far longer than a list of patterns.
