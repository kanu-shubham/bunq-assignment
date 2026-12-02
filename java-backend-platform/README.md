# Java Backend Platform

A production-style payments backend in **Java 21 and Spring Boot 3.4**. It has five microservices on Postgres, Redis and Kafka, and it's built to teach backend engineering from the basics up to the topics senior and staff Java interviews focus on: **concurrency, latency, distributed systems and large-scale data**.

Everything here builds, has tests, and was measured against real Postgres 16, Redis 7 and Kafka 3.7. The learning path is in **[docs/LEARNING.md](docs/LEARNING.md)**.


> **New to backend?** Read [docs/BACKEND-BASICS.md](../docs/BACKEND-BASICS.md) first: HTTP, status codes, SQL, transactions, concurrency, idempotency, caching and events, explained from zero.

## Architecture

```
                    ┌──────────────────────────── gateway :8080 ───────────────────────────┐
  client ──HTTP──▶  │ request id · 2 s budget · Semaphore load shedding · Redis rate limit  │
                    │ JDK HttpClient + circuit breaker + safe retries · cache + singleflight│
                    │ parallel fan-out on virtual threads (context carried across threads)  │
                    └───────────────────────────────┬──────────────────────────────────────┘
                                                    │ HTTP (x-request-id, x-request-deadline)
                    ┌──────────────── ledger :8081 ─▼──────────────────────────────────────┐
                    │ ONE transaction per transfer (TransactionTemplate, retried on deadlock)│
                    │ idempotency → FOR UPDATE in id order → validate → double-entry →      │
                    │ event into OUTBOX.            Owns schema "ledger" (Flyway)            │
                    └───────────────────────────────┬──────────────────────────────────────┘
                                                    │ LISTEN/NOTIFY wakes the relay
                    ┌──────────── outbox-relay ─────▼────┐
                    │ FOR UPDATE SKIP LOCKED → Kafka      │──▶ payments.transfers (6 partitions, key = account)
                    └─────────────────────────────────────┘          │                         │
                                         consumer group "notifier"   ▼                         ▼  group "risk"
                          ┌──────────── notifier :8083 ──────────────────┐   ┌──────────── risk :8084 ────────────┐
                          │ idempotent (processed_events, same tx)        │   │ sliding-window velocity, Redis Lua  │
                          │ DefaultErrorHandler: backoff, then DLQ topic  │   │ event time, one alert per window    │
                          │ Owns schema "notifier" (Flyway)               │   └─────────────▶ payments.risk-alerts │
                          └───────────────────────────────────────────────┘
```

| Module | What it is | Main lessons |
|---|---|---|
| `platform-common` | Framework-free building blocks | Retry with jitter, circuit breaker, bulkhead, singleflight, hedging, timeouts, token bucket, consistent hashing, ThreadLocal context propagation |
| `platform-spring` | Shared web plumbing | Request id + deadline filter (MDC logging), one error model, 502 vs 503 vs 504 |
| `ledger-service` | Owns accounts and money | `TransactionTemplate` + deadlock retry, row locking order, idempotency, double-entry, keyset pagination, Flyway |
| `outbox-relay` | Postgres → Kafka | Transactional outbox, `SKIP LOCKED`, LISTEN/NOTIFY, `SmartLifecycle`, `volatile` |
| `notifier-service` | Kafka consumer | Idempotent consumer, Spring Kafka `DefaultErrorHandler` + `DeadLetterPublishingRecoverer`, a schema per service |
| `risk-service` | Kafka consumer | Stream processing, sliding window in Redis (Lua), fan-out through consumer groups |
| `gateway-service` | Public API | Semaphore load shedding, distributed rate limit, deadlines, safe retries, cache-aside, virtual-thread fan-out |
| `tools` | Plain Java | 1M-row jobs (`COPY`, thread pools), concurrency demos (virtual threads, races, deadlocks, memory model), load generator |

**Hand-written versus libraries:** the resilience patterns in `platform-common` are written by hand so you can read how they work inside. In production you'd use **Resilience4j**, which provides CircuitBreaker, Retry, Bulkhead, TimeLimiter and RateLimiter with the same concepts and names. Retries and dead letters on the Kafka side use Spring Kafka's own production classes.

## Run it

Build:

```bash
mvn -q install -DskipTests -DskipITs
```

Start all five services (needs local Postgres with a database called `platform_java`, Redis and Kafka):

```bash
./run-all.sh
```

Or the whole stack with Docker (files written but **not tested here**, because there was no Docker daemon):

```bash
docker compose up --build
```

Try it:

```bash
curl -s -XPOST localhost:8080/v1/accounts -H 'content-type: application/json' -d '{"owner":"alice","currency":"EUR","initialBalanceCents":10000}'
```

```bash
curl -s -XPOST localhost:8080/v1/transfers -H 'content-type: application/json' -H 'Idempotency-Key: my-unique-key-1' -d '{"fromAccount":"<id>","toAccount":"<id>","amountCents":2500,"currency":"EUR"}'
```

## Tests

```bash
mvn verify
```

This runs **56 tests**:

**25 unit tests** (surefire, `*Test`) cover every resilience primitive, using fake clocks where time matters. One test proves the ThreadLocal trap: the request context is lost on another thread unless it's wrapped.

**31 integration tests** (failsafe, `*IT`) run against real Postgres, Redis and Kafka:

| Area | What the tests prove |
|---|---|
| Ledger | 300 concurrent random transfers keep the total money unchanged, never go negative, and the entries explain every balance. 20 concurrent duplicates move money once. 200 opposite-direction transfers don't deadlock. Rejections are stored and replayed. Pagination visits every entry once. The HTTP contract holds. |
| Relay | 4 relays in parallel publish 1,000 events exactly once. A failed publish leaves rows for the next attempt. Publishing to real Kafka carries headers, and republishing after a crash produces a duplicate as expected. |
| Notifier | A duplicate event is applied once. A temporary failure through real Kafka is retried, then succeeds. A permanent failure and a poison message both go to the DLQ, with no partial side effects. |
| Risk | Exactly one alert when an account goes over its limit. Replays aren't counted twice. |
| Gateway | Request id and deadline are propagated. 4xx responses don't open the circuit. A failing ledger gives 502, then the open circuit answers 503 fast. A hanging ledger gives 504 within the budget. A transfer POST is retried safely; an account POST never is. 429 comes with Retry-After. The overview's calls run in parallel, are cached and coalesced. Load shedding admits exactly 3 of 10 requests. |

## Measured results

On a 4-core cloud VM, all services and infrastructure ran on the same machine.

**Load test** (`LoadTest 50 15`: 50 concurrent users for 15 s through the gateway, after a 5 s warm-up):

| Endpoint | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| GET overview (cached, 2 calls in parallel) | 5,384 | 49 ms | 128 ms | 173 ms |
| GET account | 2,765 | 49 ms | 101 ms | 131 ms |
| POST transfer (transaction + outbox) | 2,713 | 106 ms | 194 ms | 251 ms |

Throughput was **724 requests/s** with no errors. After the run:
- the total balance was exactly the starting amount;
- no account was negative;
- the entries summed to 0;
- every outbox event was published.

Throughput is about half the Node version's on the same machine, because the CPU was saturated. Six JVMs (5 services plus the load generator) shared 4 cores with Postgres, Redis and Kafka, each JVM with its own JIT and GC threads. Don't compare the two raw numbers: in production every service gets its own nodes.

**Large data** (1,000,000 transactions, 61 MB CSV):

| Job | Result |
|---|---|
| Generate the CSV | 0.7 s, 1.4M rows/s |
| Import via `COPY` with validation | 999,980 rows in 2.0 s (500k rows/s); the 20 broken rows were rejected with reasons |
| The same import with `-Xmx32m` | Same speed, peak heap **21 MB**: memory is set by the chunk size, not the file size |
| Aggregate on a fixed thread pool | 1 thread: 613 ms. 4 threads: 306 ms |
| 50 rows at depth 900,000 | `OFFSET`: 62.6 ms. Keyset: 0.22 ms |

**Concurrency demos** (`tools/.../learn`):

| Demo | Result |
|---|---|
| 10,000 blocking tasks | 200 platform threads: 5,047 ms. Virtual threads: 213 ms |
| CPU-bound work | No difference between platform and virtual threads |
| 8 threads × 1M increments | `int++` ended at 2,987,542 and `volatile int++` at 2,034,660. `synchronized`, `AtomicLong` and `LongAdder` all reached 8,000,000, and `LongAdder` was fastest (40 ms) |
| 100 withdrawals from a balance of 50 | Naive read-modify-write: 100 succeeded (wrong). Atomic UPDATE, `FOR UPDATE` and optimistic locking: 50 each (correct) |
| Deadlock | The JVM detected 2 deadlocked threads. Ordered locking finished. `tryLock` timed out cleanly |
| Memory model | A loop on a plain boolean flag never stopped; a `volatile` flag stopped it |
| Fan-out to 100 backends | p95 295 ms. With a hedge after 15 ms: **27 ms**, for 1% extra calls |

## Problems found while building, and how they were fixed

These make good interview stories.

1. **Text blocks strip trailing spaces.** The SQL `"""... returning """ + COLUMNS` became `returningid, ...`, and every transfer failed with "bad SQL grammar". Fixed in `LedgerService.java`.
2. **Bean name clash.** A filter named `RequestContextFilter` collided with Spring's own `requestContextFilter` bean, so the app refused to start. Renamed to `RequestTracingFilter`.
3. **Two constructors, no `@Autowired`.** Spring couldn't choose a constructor for `LedgerClient`, and the gateway failed at startup.
4. **A flaky timing test.** The test "the two calls ran in parallel" first asserted a total time under 190 ms and failed at 199 ms, because of test overhead. It now records *when* each call started and checks they started together, which is the robust way to prove parallelism.
5. **The Node version's load-shedding race** (check, then `await`, then increment) is avoided here by design: `Semaphore.tryAcquire` checks and reserves in one atomic step. See `AdmissionFilter.java`.

## What a real deployment would add

These are left out on purpose, but you should be able to explain each one:
- authentication (Spring Security with OAuth2 or JWT at the gateway, mTLS between services);
- secrets management;
- OpenTelemetry tracing (Micrometer Tracing; the request id and context propagation here is the core of it);
- Testcontainers in CI, so the integration tests start their own Postgres, Redis and Kafka;
- read replicas and partitioned tables for the ledger;
- a schema registry for events;
- Kubernetes manifests (liveness and readiness probes already exist under `/actuator/health`).
