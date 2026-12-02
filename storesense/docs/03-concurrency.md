# 3. Concurrency

"Node is single-threaded" is half true. Your JavaScript runs on one thread; I/O, timers, DNS, crypto and file access run concurrently underneath. Concurrency problems in Node are therefore mostly about **too much** concurrency (unbounded fan-out), **ordering**, **CPU work on the loop**, and **races in shared state outside the process** (the database, Kafka).

## 1. Bounding concurrency: the semaphore

`src/platform/concurrency/semaphore.ts`

```ts
const sem = new Semaphore(20, 100);   // 20 in flight, 100 may wait, the rest are rejected
await sem.run(() => db.query(...));
```

- **Why:** `await Promise.all(10_000 items)` really opens 10,000 connections or sockets at once.
- **Bounded queue:** when the queue is full, `acquire` throws `OverloadedError` **immediately**. A fast "no" beats a slow "yes" that times out later.
- **Used by:** the gateway's load shedding (`new Semaphore(500, 0)`: queue of zero, so it rejects instantly when saturated).

## 2. Ordering: serial per key, parallel across keys

`src/platform/concurrency/keyedExecutor.ts`

Events for one device must be processed in order (its state machine depends on it), but device A should never wait for device B. That's exactly what Kafka does with partitions, and the keyed executor does the same inside one process (the actor model idea).

**Test:** `test/platform/concurrency.test.ts` shows b1 finishing before a1 (different keys), a2 waiting for a1 (same key), and a failing task not blocking its key.

## 3. Batching (group commit)

`src/platform/concurrency/batcher.ts`

Many callers each add one item and **await their own result**. The batcher flushes when it has `maxSize` items **or** after `maxWaitMs`, then resolves everyone. Used in the edge bridge (`src/services/edge/bridge.ts`): hundreds of store gateways publish concurrently, and one Kafka request carries up to 500 of them.

- Throughput rises massively (chapter 4: 118× for database inserts).
- Latency rises by at most `maxWaitMs` (10 ms here).
- Each caller still gets its own "Kafka has it" confirmation, so delivery guarantees don't change.
- `maxPending` gives backpressure.

## 4. Single-flight: collapse identical concurrent work

`src/platform/concurrency/singleFlight.ts` and `TtlLruCache.getOrLoad` in `src/platform/cache.ts`.

When a hot cache key expires, 500 concurrent requests would all hit the database (a **cache stampede**). Single-flight runs the loader once and shares the promise. **Test:** 50 concurrent loads → 1 call.

## 5. Worker threads: measure before you offload

`src/platform/concurrency/workerPool.ts`, used by `src/services/predictor/service.ts`.

The predictor scores every device every few seconds. With 50,000 devices that's real CPU work. Here is what we measured (`npx tsx scripts/bench/eventLoop.ts`), in the order we learned it:

| Version | Total time | Event loop blocked (worst) |
|---|---|---|
| Inline on the main thread | 457 ms | **455 ms**: every request waits up to half a second |
| Worker pool, first version (structured clone of nested arrays) | 1,881 ms (1 thread) | 47 ms, and **slower** overall |
| Worker pool, data packed into a `Float64Array` and **transferred** (2 threads) | 372 ms | **13 ms** |
| Same, heavier model (`--heavy`), 4 threads | 406 ms vs 827 ms inline | 18 ms vs 826 ms |

Lessons:
- **Copying data to a worker is main-thread work.** `postMessage` structured-clones its payload. 50,000 × 60 small arrays cost more than the math. Fix: pack into a typed array and pass its `ArrayBuffer` in the **transfer list**, which moves ownership with zero copy (`src/services/predictor/packing.ts`).
- Workers keep the loop **responsive** even when they don't make the job faster.
- They make it **faster** only when CPU per byte transferred is high, and you have cores.
- A real pool needs a bounded queue, per-task timeouts (a stuck task gets its worker terminated and replaced) and crash recovery. **Test:** `worker pool ... times out stuck tasks and recovers`.

## 6. Races outside the process: the database

Most real concurrency bugs in backends happen in the database, between processes. Each pattern below is implemented and **tested under real concurrency against Postgres** (`test/data/repos.test.ts`):

| Race | Fix | Where |
|---|---|---|
| Two admins edit the same device | **Optimistic concurrency**: `UPDATE ... WHERE version = $expected`, HTTP `If-Match` / `412` | `src/data/pg/devices.ts`, `PATCH /api/admin/devices/:id` |
| A client retries POST while the first is still running | **Idempotency key** with a unique constraint, `ON CONFLICT DO NOTHING`; the second request waits for the first to commit, then returns the same command | `src/data/pg/commands.ts` |
| Several relay instances read the same outbox rows | `SELECT ... FOR UPDATE SKIP LOCKED`: each instance claims different rows | `pgOutboxRepo.claimAndPublish` |
| Several replicas run migrations at startup | **Advisory lock**: one migrates, the others wait | `src/platform/db/migrate.ts` |
| Two transactions update rollup rows in different orders | Consistent order (`ORDER BY` in the upsert) to avoid deadlocks; `withTx` retries `40P01`/`40001` | `src/data/pg/telemetry.ts`, `src/platform/db/pool.ts` |
| Read-then-write ("check stock, then decrement") | Do it in **one statement** (compare-and-set in the `WHERE`), or lock the row | `updateMaxTemp`, `markAcked` |

The tests fire three concurrent requests with the same idempotency key (exactly one command and one outbox row), three concurrent relays (40 rows published, zero duplicates), and two concurrent versioned updates (exactly one conflict).

## 7. Parallelism across processes: Kafka partitions

- A topic with 24 partitions can be consumed by up to 24 instances of a service; Kafka assigns partitions to group members.
- Within a partition, order is guaranteed; across partitions, nothing is.
- Inside one instance, kafkajs processes several partitions concurrently (`partitionsConsumedConcurrently: 4` in `src/platform/bus/KafkaBus.ts`).
- **Scale out:** `docker compose up --scale normaliser=3`, or start another process with `SERVICES=normaliser`.

**Stateful services are harder to scale.** `health` and `predictor` keep per-device state in memory. With several instances, Kafka splits the partitions, but after a rebalance an instance still holds state for devices it no longer owns. Kafka Streams solves this with task-owned state stores and changelog topics. This project restores state from a changelog (`device.state`) but runs one instance of each, and says so (chapter 7).
