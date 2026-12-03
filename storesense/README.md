# StoreSense

A production-style **retail IoT platform in Node.js/TypeScript**: about 100 simulated store devices (or 50,000 from the load generator) stream telemetry through **nine microservices** on **Kafka**, **Postgres** and **Debezium CDC**, into a live operations dashboard.

It's built to **teach backend engineering**: concurrency, latency, distributed systems and large-scale data. It's load-tested and chaos-tested, and every claim below was measured on this code. Start with the **[learning guide](docs/README.md)**, then read the code with the **[line-by-line walkthrough](docs/walkthrough/README.md)** (beginner and staff notes for every block).

![services](https://img.shields.io/badge/services-9-blue) ![tests](https://img.shields.io/badge/tests-47%20passing-green)

## Quick start

No infrastructure needed (in-memory bus and storage, same code paths):

```bash
npm install && npm start
```

Open http://localhost:3000.

With real Kafka, Postgres and Debezium, each service as its own process ([details](docs/08-running-it.md)):

```bash
scripts/infra/local.sh start
```

```bash
scripts/run-services.sh start
```

Or with Docker:

```bash
docker compose up --build
```

## Architecture

```
devices ─▶ store gateway (outbox) ─▶ bridge ─▶ telemetry.raw ─▶ normaliser ─▶ telemetry.clean ─┬─▶ telemetry-store ─▶ Postgres (day partitions + rollups)
                ▲                                                  └─▶ telemetry.dlq             ├─▶ health ─▶ alerts, device.state
                └── device.commands ◀── outbox-relay ◀── outbox ◀── command-api ◀── gateway ◀── browser
                                                                                                 └─▶ predictor (worker threads) ─▶ risk, work orders
Postgres devices ──WAL──▶ Debezium ──▶ device.registry (compacted) ──▶ health, predictor, query-api ──▶ SSE dashboard
```

| Service | Role | Key techniques |
|---|---|---|
| `edge` | Simulated devices, store gateways, MQTT→Kafka bridge | Local outbox, group commit, command expiry |
| `normaliser` | Validate, convert units, dedupe, dead-letter | Batch consume/produce, zod |
| `health` | Breach and offline detection | Registry bootstrap, changelog restore, event time vs wall-clock |
| `predictor` | Failure risk, work orders | Worker-thread pool with transferable buffers |
| `telemetry-store` | Postgres sink | Idempotent `unnest` batches, exactly-once rollups, partitions |
| `command-api` | Commands and device settings | Idempotency keys, transactional outbox, optimistic concurrency |
| `outbox-relay` | Outbox → Kafka | `SKIP LOCKED`, `LISTEN/NOTIFY` |
| `query-api` | Read side (CQRS) | Read model from topics, keyset pagination, rollup series, streaming CSV, cache + single-flight, SSE |
| `gateway` | Front door | Rate limiting, load shedding, timeouts, safe retries, circuit breakers, streaming proxy |

## Measured results

| | |
|---|---|
| Sustained ingest (9 processes, real Kafka) | ~4,700 readings/s, 50,000 devices |
| End-to-end latency | p50 73 ms · p95 212 ms · p99 243 ms |
| Exactly-once storage, 2% duplicates injected | 93,000 events → 93,000 rows |
| `kill -9` two services mid-stream | still exactly once |
| Postgres down 15 s under load | still exactly once; stream unaffected |
| Batching (Postgres inserts) | 689 → 81,343 rows/s (118×) |
| CPU work: inline vs worker threads | loop blocked 455 ms → 13 ms |
| CDC: commit → Debezium → read model | 591 ms |

## Repository layout

```
src/
  platform/     reusable building blocks: bus (Kafka + in-memory), http, logging, metrics, tracing context,
                lifecycle, config, resilience (retry/timeout/breaker), concurrency (semaphore, keyed executor,
                batcher, single-flight, worker pool), cache, rate limiter, db (pool, transactions, migrations)
  data/         repository interfaces + in-memory and Postgres implementations
  domain/       topics and types
  services/     one folder per service (service.ts is the entry point)
  runtime.ts    what each service gets; main.ts picks services via SERVICES=
migrations/     SQL (devices + CDC publication, commands + outbox, partitioned telemetry + rollups)
public/         dashboard (vanilla JS, no build step)
scripts/        infra (no-Docker Kafka/Postgres/Debezium), run-services, loadgen, benchmarks, chaos
test/           platform, data contract (memory + Postgres), services
docs/           the learning guide
```

## Honest limitations

No authentication yet; health and predictor run as single instances; JSON instead of Avro/Protobuf; the Compose file wasn't run where this was built (the same topology was run with native processes). See [operations](docs/07-operations.md#known-limitations-be-upfront-about-these).
