# 9. Interview guide

## First, be honest about what this is

This is a **personal project**: a production-style system you designed, built, load-tested and broke on purpose. It is strong evidence of skill, and it is **not** production experience at a company. Present it exactly like that:

> "At work I built [your real project, described as it really was]. To go deeper on distributed systems, I built StoreSense, a production-style version on Kafka, Postgres and Debezium, and load-tested and chaos-tested it. Happy to walk through either."

Interviewers respect this. They are very good at spotting inflated claims, and a project you can defend line by line beats a vague claim every time.

## The 2-minute pitch

> "StoreSense monitors about 50,000 refrigeration and HVAC devices across stores. Devices report through a store gateway with a local outbox, so store outages just buffer. A bridge writes to Kafka using group commit, and everything is keyed by device for per-device order.
>
> It's nine Node.js services. A normaliser validates and deduplicates in batches. A health service runs per-device state machines: event time for breaches, wall-clock time for offline detection. It bootstraps the device registry from a compacted topic before consuming, and restores its state from a changelog topic. A predictor scores failure risk on worker threads. A sink writes to day-partitioned Postgres with an idempotent batch insert that also updates rollups in the same statement, so redelivery never double-counts.
>
> Commands use idempotency keys and a transactional outbox. Device settings reach Kafka through Debezium CDC, so there are no dual writes anywhere. A gateway handles rate limiting, load shedding, timeouts, safe retries and circuit breakers.
>
> I load-tested it at about 4,700 readings a second across 50,000 devices with a p99 of 243 ms, and verified exactly-once storage while killing consumers with kill -9 and taking the database down. Those chaos tests found three real bugs, which I can walk through."

## Five stories (situation → what happened → what you did → lesson)

Use these for "tell me about a hard bug" or "a time you were wrong".

**1. Deduplication that lost data.**
The normaliser drops duplicate events by `eventId`. My first version recorded IDs as seen *before* Kafka confirmed the publish. If the publish failed, the bus redelivered the batch, and every event looked like a duplicate and was dropped. Silent data loss on exactly the path that's supposed to make retries safe. I moved the "remember" step after the successful publish and added a regression test. *Lesson:* state changes that assume success must happen after success; and in-memory dedupe is an optimisation, while the idempotent write is the guarantee (the chaos test later showed 3 duplicates passing the normaliser after `kill -9`, all absorbed by the sink).

**2. Debezium heartbeats broke CDC.**
The connector snapshotted the table fine, then the task failed with `Unknown field: device_id`. Debezium's heartbeat records go through the same transform chain and don't have that field. I scoped the transforms to the devices topic with a predicate, and gave heartbeats a topic because broker auto-creation was off. *Lesson:* read the failure trace; infrastructure emits records you didn't write.

**3. A database restart crashed a service.**
During the DB-outage chaos test, the outbox relay died with an uncaught exception. node-postgres only listens for errors on idle pooled connections; a connection checked out mid-transaction emitted `error` with no listener. I wrote a checkout helper that listens while checked out and destroys broken connections. After that, every service survived the outage, and a command that was stuck in the outbox was published on recovery and correctly acked `EXPIRED` because its TTL had passed. *Lesson:* crash-only is right for unknown states, but expected failures need handling; chaos testing finds what code review doesn't.

**4. Worker threads made it slower.**
Scoring 50,000 devices on the main thread blocked the event loop for 455 ms. Moving it to a worker pool made the total *slower* and still blocked the loop, because structured-cloning 50,000 × 60 small arrays costs more than the math. I packed the windows into a `Float64Array` and transferred the buffer zero-copy: worst loop delay 13 ms, and faster overall with 2+ threads. *Lesson:* measure before you optimise; moving data between threads is main-thread work.

**5. Unknown devices created 23,465 alerts.**
After a load test with 20,000 synthetic devices, the dashboard showed 23,465 alerts. The health service tracked any device it saw, and all of them went silent when the test stopped. Because the registry is now guaranteed fully loaded before consumption, "not in the registry" really means unknown, so I ignore and count those readings. *Lesson:* bootstrapping reference data isn't just about correctness at startup; it lets you trust a "not found".

## Question bank

### Node.js
- **How does Node handle 10,000 concurrent requests on one thread?** I/O is handed to the OS and libuv; the event loop runs callbacks as results arrive. Concurrency is high as long as no callback does long synchronous work. I monitor event-loop delay p99 on every service.
- **When do you use worker threads?** CPU-bound work: model scoring, compression, big JSON transforms. Use a bounded pool with timeouts, and transfer typed arrays instead of cloning. I measured that cloning can cost more than the work.
- **How do you shut down gracefully?** Readiness false → drain delay → stop intake → finish in-flight work and flush buffers → close connections → exit. Consumers leave their group immediately, so there's no session-timeout wait.
- **How do you propagate request context?** AsyncLocalStorage plus a W3C `traceparent` header on HTTP and Kafka.

### Concurrency
- **Two users edit the same record?** Optimistic concurrency: a version column, `If-Match`/`ETag`, `UPDATE ... WHERE version = $v`, and `412` on conflict.
- **A client retries a POST?** An idempotency key with a unique constraint; same key and same body → the same result; same key with a different body → `422`.
- **Several workers processing a job table?** `FOR UPDATE SKIP LOCKED`. Know the trade-off: per-key ordering across workers is lost.
- **How do you limit concurrency in Node?** A semaphore with a bounded queue; reject fast when the queue is full.

### Latency
- **Why percentiles?** Averages hide the tail, and fan-out makes the tail common.
- **How do you reduce latency under load?** Batch (it trades a few ms for a lot of throughput), cache with single-flight, put timeouts everywhere, shed load early, keep data shapes small (keyset pagination, rollups).
- **Retries: when are they dangerous?** On non-idempotent operations, and when every layer retries (multiplication). Use full jitter, retry only transient errors, retry at one layer.
- **What does a circuit breaker buy you?** Fail-fast instead of waiting on timeouts, and breathing room for the dependency. I measured 503 in 1–2 ms once open.

### Distributed systems
- **Exactly-once?** At-least-once delivery plus idempotent processing. Kafka transactions give exactly-once only within Kafka. My sink also updates aggregates from only the rows actually inserted, in one statement.
- **How do you avoid dual writes?** A transactional outbox for events created by the app; CDC for changes to tables. One writer per topic.
- **What happens when a consumer crashes?** Its uncommitted messages are redelivered to the new owner after a rebalance. With `kill -9` there's a pause of up to the session timeout. I measured 21 s with a 30 s timeout, then made it configurable.
- **What's the hardest CDC failure?** A stalled replication slot keeps WAL forever and can fill the database's disk. Cap it with `max_slot_wal_keep_size` and alert on slot lag.
- **How do you scale a stateful stream processor?** Partition-owned state with a changelog topic (what Kafka Streams does). Mine restores from a changelog but runs one instance, and I'd move to Kafka Streams or Flink to scale it.

### Data
- **Why partition the time-series table?** Retention becomes `DROP TABLE` (instant, no bloat), and queries prune to the relevant days.
- **Why not OFFSET pagination?** It gets slower with depth and shifts under inserts; keyset seeks the index.
- **How do you export 100 million rows?** A server-side cursor, streamed to the response with backpressure, in constant memory.

## What you'd do next (shows judgement)

1. Authentication and authorisation (OIDC at the gateway, mTLS between services, Kafka ACLs).
2. Avro or Protobuf with a schema registry and compatibility checks in CI.
3. Move health and predictor to Kafka Streams or Flink for partition-owned, replicated state.
4. OpenTelemetry exporters (the `traceparent` plumbing is already there), and SLO-based alerts.
5. A time-series store (TimescaleDB or ClickHouse) once a single Postgres can't take the 10× peak.
6. Kubernetes manifests with probes, a PodDisruptionBudget, and HPA on consumer lag.
