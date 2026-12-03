# StoreSense learning guide

This guide teaches backend engineering in Node.js using one real, working system. Every idea points to the file that implements it and gives you a command to see it happen. The numbers quoted were **measured on this codebase**, not copied from a blog.

## Learning path

Read in order. Each chapter builds on the one before.

| # | Chapter | You will be able to explain |
|---|---|---|
| 1 | [Architecture](01-architecture.md) | What each service does, why it's a separate service, how data flows |
| 2 | [Node.js fundamentals](02-node-fundamentals.md) | Event loop, async errors, streams and backpressure, AsyncLocalStorage, graceful shutdown |
| 3 | [Concurrency](03-concurrency.md) | I/O vs CPU work, semaphores, per-key ordering, batching, worker threads, race conditions in the database |
| 4 | [Latency](04-latency.md) | Percentiles, batching trade-offs, caching, timeouts, retries, circuit breakers, load shedding |
| 5 | [Distributed systems](05-distributed-systems.md) | Kafka semantics, idempotency, transactional outbox, CDC, rebalances, tracing, failure modes |
| 6 | [Data at scale](06-data-at-scale.md) | Capacity math, partitioned tables, batch inserts, exactly-once rollups, keyset pagination, streaming exports |
| 7 | [Operations](07-operations.md) | Health vs readiness, metrics, logs, deploys, scaling, runbooks, known limits |
| 8 | [Running it](08-running-it.md) | Every command: zero-infra mode, real Kafka/Postgres/Debezium, Docker, tests, load and chaos |
| 9 | [Interview guide](09-interview-guide.md) | How to present this honestly, with real stories and a question bank |

**Want to read the code itself?** The [line-by-line walkthrough](walkthrough/README.md) follows one click from the browser to the database and back, with a beginner note and a staff note for every block of code.

## Measured results (this codebase, one 4-core VM)

| What | Result | Chapter |
|---|---|---|
| Sustained ingest, 9 services as separate processes, real Kafka | ~4,700 readings/s across 50,000 devices | 4, 6 |
| End-to-end latency (device timestamp → clean record) | p50 73 ms, p95 212 ms, p99 243 ms | 4 |
| Exactly-once storage with 2% duplicates injected | 93,000 events → 93,000 rows | 5, 6 |
| `kill -9` normaliser + sink mid-stream | 86,460 events → 86,460 rows (3 duplicates got past the normaliser; the sink absorbed them) | 5 |
| Postgres down 15 s under load | 89,160 → 89,160 rows; streaming path unaffected (p99 159 ms) | 5 |
| Batch insert, batch size 1 vs 5,000 | 689 vs 81,343 rows/s (118×) | 4, 6 |
| CPU work inline vs worker threads (50,000 devices) | event loop blocked 455 ms vs worst 13 ms | 3 |
| CDC: DB commit → Debezium → Kafka → read model | 591 ms | 5 |
| Gateway with upstream dead | first 4 requests 502 (after retries), then 503 in 1–2 ms (breaker open) | 4 |
| Tests | 47 passing (unit, contract tests on memory + Postgres, integration) | 8 |

## Five real bugs this project found (and fixed)

These are the best interview material you have, because they really happened while building it. Details in [chapter 9](09-interview-guide.md).

1. **Dedupe before publish = silent data loss.** The normaliser marked events as "seen" before Kafka confirmed the write; a retried batch would have been dropped as duplicates. ([chapter 5](05-distributed-systems.md#dedupe-is-best-effort-idempotency-is-the-guarantee))
2. **Debezium heartbeats broke the transform chain.** Heartbeat records have no `device_id`, so the connector task failed. Fixed with a predicate. ([chapter 5](05-distributed-systems.md#cdc-with-debezium))
3. **`node-postgres` checked-out client crashed the process** during a database outage (no error listener while checked out). Found by the chaos test. ([chapter 2](02-node-fundamentals.md#errors-that-kill-processes))
4. **Worker threads made things slower** until data was packed into a typed array and *transferred* instead of cloned. ([chapter 3](03-concurrency.md#5-worker-threads-measure-before-you-offload))
5. **Fake devices from the load test created 23,465 alerts**: unknown devices must not create state. ([chapter 5](05-distributed-systems.md#bootstrap-reference-data-before-the-stream))
