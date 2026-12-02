# Learning path: Java backend from basics to staff level

Work through the levels in order. For each topic:
1. Read the file. The Javadoc at the top explains the idea.
2. Run the demo or test.
3. Do the exercise.
4. Answer the interview question out loud.

Every demo runs from the tools jar, built with:

```bash
mvn -q install -DskipTests -DskipITs
```

Then run any demo like this:

```bash
java -cp tools/target/tools.jar com.example.platform.tools.learn.L1VirtualThreads
```

| Level | Theme | You can say after it |
|---|---|---|
| 1 | Java concurrency fundamentals | "I know which tool fixes which concurrency bug, and why." |
| 2 | A production Spring Boot service | "My services have validation, structured logs, health probes, metrics and graceful shutdown." |
| 3 | Data correctness | "I can make money movement correct under concurrency and retries." |
| 4 | Latency and resilience | "I design for p99 and for dependencies failing." |
| 5 | Distributed systems | "I know why the outbox exists and how to get exactly-once effects from at-least-once delivery." |
| 6 | Large-scale data | "I can process millions of rows in constant memory and paginate them fast." |
| 7 | Operating at scale | "I can load test, read percentiles, and do capacity math." |

---

## Level 1: Java concurrency fundamentals

### 1.1 Virtual threads
**File:** `tools/.../learn/L1VirtualThreads.java`

**Measured:** 10,000 tasks that each block for 100 ms:
- a pool of 200 platform threads took **5,047 ms** (10,000 / 200 × 100 ms);
- virtual threads took **213 ms**;
- CPU-bound work showed no difference.

**Know:**
- A virtual thread parks when it blocks, freeing its OS carrier thread. That's why the services set `spring.threads.virtual.enabled: true` and use plain blocking code (JDBC, JDK HttpClient) with no reactive framework.
- In Java 21, blocking inside `synchronized` *pins* the carrier thread (fixed in Java 24). So keep `synchronized` blocks free of I/O. `CircuitBreaker` does exactly that: the protected call runs outside the lock.
- Unlimited threads still need limits on what they share. Virtual threads make 10,000 concurrent DB calls *possible*, but the Hikari pool has 20 connections. Bound the concurrency with a `Semaphore` or `Bulkhead`.

**Interview:** *"Virtual threads versus WebFlux?"*
Virtual threads give reactive-level concurrency for I/O-bound services while keeping simple blocking code, readable stack traces and normal debugging. Reactive still makes sense for streaming and backpressure-heavy pipelines.

### 1.2 Races and the tools that fix them
**File:** `L3RaceConditions.java` (part 1)

**Measured:** 8 threads × 1,000,000 increments:

| Approach | Result | Time | Why |
|---|---|---|---|
| `int++` | 2,987,542 | 36 ms | Read, add and write are 3 steps: lost updates |
| `volatile int++` | 2,034,660 | 188 ms | **Visibility is not atomicity** |
| `synchronized` | 8,000,000 | 663 ms | Correct; threads queue for the lock |
| `AtomicLong` | 8,000,000 | 176 ms | Lock-free compare-and-swap (CAS) |
| `LongAdder` | 8,000,000 | 40 ms | Per-thread cells; best for hot counters |

In the code: `SingleFlight` uses `ConcurrentHashMap.putIfAbsent` (atomic check-and-insert), and `MemoryTokenBucket` uses `compute` (an atomic update per key).

### 1.3 The Java memory model
**File:** `L5Visibility.java`

**Measured:** a loop polling a plain `boolean` **never stopped** after another thread set it. The `volatile` version stopped at once. The JIT is allowed to read a non-volatile field once and keep the value in a register.

**In the code:** `RelayLoop.running` is `volatile`, because the shutdown thread writes it and the relay thread reads it.

**Rule:** share mutable state between threads only through `volatile`, a lock, `Atomic*` or a concurrent collection. Records (immutable) are the easiest of all.

### 1.4 Deadlocks
**File:** `L4Deadlocks.java`

**Measured:** two threads locking A→B and B→A deadlock, and `ThreadMXBean.findDeadlockedThreads()` reports both. Locking in the same order for everyone fixes it. `tryLock(timeout)` is the defence in depth.

The ledger applies the same rule to database rows: `order by id for update`.

### 1.5 Composing concurrent work
**File:** `L2CompletableFutures.java`

**Measured:** 20 calls of 100 ms each:

| Approach | Time |
|---|---|
| Sequential | 2,004 ms |
| `allOf` | 114 ms (fails as a whole) |
| Per-call `exceptionally` | 102 ms |
| `Semaphore(5)` | 403 ms |
| `orTimeout(50 ms)` | 51 ms |

**The ThreadLocal trap:** `RequestContext` is a `ThreadLocal`, and it does **not** follow work handed to another thread. The gateway's overview fan-out wraps each task with `RequestContext.wrap(...)`. The unit test `threadLocalContextIsLostOnAnotherThreadUnlessWrapped` proves both sides.

---

## Level 2: A production Spring Boot service

**Files:** `platform-spring/*`, each service's `application.yml`, `LedgerController.java`

| Concern | How it's done here |
|---|---|
| Validation | Records with Jakarta constraints (`@NotNull`, `@Pattern`) and `@Valid`; one error shape from `GlobalExceptionHandler` |
| Request tracing | `RequestTracingFilter`: x-request-id in or generated, returned, and put in the MDC, so it appears in every log line |
| Logs | Spring Boot 3.4 structured logging (`logging.structured.format.console: ecs`): JSON with the MDC included |
| Config | `application.yml` with `${ENV:default}`; typed `@ConfigurationProperties` records (`GatewayProperties`) |
| Health | Actuator `/actuator/health/liveness` and `/readiness`, ready for Kubernetes probes |
| Metrics | Micrometer + Prometheus (`/actuator/prometheus`), percentile histograms for HTTP |
| Shutdown | `server.shutdown: graceful`: stop accepting, finish in-flight requests, then close pools. `SmartLifecycle.stop()` for the relay loop |
| Migrations | Flyway per service, own schema, and Flyway's own lock for concurrent deploys |

**Exercise:** add `GET /v1/accounts/{id}/notifications`. The gateway calls a new notifier endpoint, which reads its own schema. Add an integration test.

---

## Level 3: Data correctness

**File:** `ledger-service/.../LedgerService.java`, read top to bottom.

1. **Idempotency lookup.** A retried request returns the stored result.
2. **`select ... where id = any(?) order by id for update`.** Locking in a fixed order means no deadlocks. Test: `oppositeDirectionTransfersDoNotDeadlock`.
3. **Validate inside the lock.** The balance can't change between the check and the debit.
4. **Double-entry rows and balance updates.** `CHECK (balance_cents >= 0)` backs them up.
5. **Outbox row** in the same transaction.
6. **`DuplicateKeyException` on the idempotency key.** A concurrent duplicate committed first, so return its result. Test: 20 concurrent duplicates, exactly one does the work.

**`Transactions.inTransaction`** retries on `ConcurrencyFailureException` (deadlock or serialization failure). It's programmatic rather than `@Transactional` because the retry must wrap the *whole* transaction.

**Race conditions in the database** (`L3RaceConditions` part 2): a naive read-modify-write let 100 withdrawals succeed against a balance of 50. A conditional UPDATE, `FOR UPDATE` and optimistic locking (version column) each let exactly 50 through.

**Interview:** *"Design an idempotent payments API."*
- The client sends `Idempotency-Key`.
- The server stores key, request hash and result in the same transaction as the money movement, protected by a unique constraint.
- A replay returns the stored result with `Idempotent-Replayed`.
- The same key with a different body returns 409.

---

## Level 4: Latency and resilience

| Pattern | File | One-line rule |
|---|---|---|
| Timeout | `HttpRequest.timeout`, `Timeouts.java` | Every remote call has one, and it cancels the work (interrupt) |
| Deadline propagation | `RequestTracingFilter`, `LedgerClient` | The gateway sets a 2 s budget; each attempt gets `min(timeout, remaining)` |
| Retry + full jitter | `Retry.java` | Retryable errors on idempotent requests only, never past the deadline |
| Circuit breaker | `CircuitBreaker.java` | Fail in microseconds while a dependency is down; probe with one trial call |
| Load shedding | `AdmissionFilter` + `Bulkhead` (Semaphore) | Reject excess work at once; `tryAcquire` checks and reserves atomically |
| Cache-aside + singleflight | `CacheAside.java`, `SingleFlight.java` | TTL jitter, one load per key, Redis down means go to the source |
| Hedged requests | `Hedge.java`, `L6TailLatency.java` | Fan-out to 100: p95 295 ms; with a hedge after 15 ms: 27 ms |
| Rate limiting | `RedisRateLimiter.java` | Lua in Redis: atomic across instances, uses Redis's clock, falls back to local |

**Order matters.** In `LedgerClient` it's breaker → retry → one attempt with a timeout, and `retryable()` returns false for an open circuit.

**Status codes the gateway returns:**
- **502:** the upstream kept failing.
- **503:** the upstream said 503, the circuit is open, or we shed load.
- **504:** the call timed out.

Each tells the client something different.

**Exercise:** use `Hedge.call` for the overview's account call. Prove with `FakeLedger` that p95 drops when 1 in 20 calls is slow.

---

## Level 5: Distributed systems

- **Transactional outbox** (`LedgerService` and `OutboxRelay`). "Commit, then send to Kafka" loses events when the process crashes in between. The outbox commits with the money. The relay publishes it and marks it published only after every Kafka acknowledgment.
- **`FOR UPDATE SKIP LOCKED`** lets relays share work: 4 relays publish 1,000 events exactly once (test).
- **LISTEN/NOTIFY** (`RelayLoop`): `PGConnection.getNotifications(timeout)` sleeps until the ledger's trigger fires.
- **At-least-once delivery, exactly-once effect** (`Notifier`): the eventId goes into `processed_events` in the same transaction as the notifications.
- **Retries and the DLQ the Spring way** (`NotifierApplication.errorHandler`):
  - exponential backoff, then `DeadLetterPublishingRecoverer`;
  - `addNotRetryableExceptions(PoisonMessageException)`;
  - DLQ records carry `kafka_dlt-exception-message` and the original topic, partition and offset.
- **Partitions and ordering:** keyed by account. `concurrency = "3"` runs 3 consumer threads over 6 partitions, each partition in order.
- **Fan-out:** the `notifier` and `risk` consumer groups each receive every event.
- **A schema per service:** the ledger owns `ledger`, the notifier owns `notifier`, and neither reads the other's tables. In production they'd be separate databases. This is the line between microservices and a distributed monolith.
- **Shared state:** the Redis Lua scripts for the rate limit and the sliding window are atomic, and the eventId as the set member makes replays idempotent.
- **Consistent hashing** (`ConsistentHashRing`, a `TreeMap` with `ceilingEntry`): adding a node moves about 20% of keys, against about 80% with modulo. Both are measured in a test.

**Interview:** *"Two services must update their data together. How?"*
Not a distributed transaction (2PC), because it's fragile and slow. Instead:
1. Give the atomic part to one service. Our ledger owns both balances.
2. Use an outbox plus idempotent consumers for everything that only needs to *know*.
3. Use a saga with compensating steps when two services really must change state.

---

## Level 6: Large-scale data

| Job | File | Measured |
|---|---|---|
| Generate 1M rows | `GenerateTransactions` | 0.7 s; streaming through a buffered writer |
| Import | `ImportTransactions` | `CopyIn.writeToCopy` in 64 KB chunks: 500k rows/s. With `-Xmx32m`, peak heap 21 MB |
| Aggregate | `AggregateParallel` | Split at newline boundaries, fixed pool sized to cores: 613 ms with 1 thread, 306 ms with 4 |
| Pagination | `PaginationBench` | At depth 900k: OFFSET 62.6 ms, keyset 0.22 ms |

**Lessons:**
- CPU work belongs on a fixed pool sized to the cores, not on virtual threads.
- Batch jobs need different settings from APIs: `set statement_timeout = 0` for the session only.
- Load first, index afterwards.

**Interview:** *"Serve a transaction history over 2 billion rows."*
- Keyset pagination on `(account_id, booked_at, id)`.
- Monthly partitions so old data can be archived.
- Read replicas.
- Precomputed aggregates.
- Never `OFFSET` deep pages, and never `COUNT(*)` per request.

---

## Level 7: Operating at scale

**Load test:**

```bash
./run-all.sh
```

```bash
java -cp tools/target/tools.jar com.example.platform.tools.bench.LoadTest 50 15
```

Measured: 724 requests/s, with p99 between 131 and 251 ms depending on the endpoint. That's CPU-bound, with 6 JVMs on 4 cores; see the README.

**Capacity math:**
- **Postgres connections:** Hikari pool × instances < `max_connections`.
- **Little's law (L = λW):** 700 requests/s at 70 ms means about 50 requests in flight. That's how to size pools and `max-in-flight`.
- **Kafka:** consumers per group ≤ partitions.
- **JVM in containers:** `-XX:MaxRAMPercentage=75` (in the Dockerfile) sizes the heap from the container's memory limit.

**What to watch:**
- `http_server_requests_seconds` percentiles
- Hikari `pending` connections
- consumer lag
- DLQ growth
- GC pauses
- JVM heap after GC

---

## How to present this project

**CV line:** Built a production-style payments platform in Java 21 and Spring Boot with five microservices, Postgres, Redis and Kafka:
- virtual threads throughout;
- idempotent double-entry ledger, safe under concurrency (verified with 300 concurrent transfers);
- transactional outbox with idempotent consumers and Spring Kafka DLQ handling;
- distributed rate limiting, circuit breakers, deadline propagation and Semaphore load shedding;
- `COPY` import of 1M rows at 500k rows/s in a 32 MB heap;
- 56 tests against real infrastructure.

**Two-minute story:**
1. Walk the architecture diagram from left to right.
2. Explain why the ledger owns both balances (consistency boundaries).
3. Tell one bug story: the text block that ate a space, or the flaky timing test and how you made it robust.
