# Node.js Backend Platform

A production-style payments backend in Node.js and TypeScript. It has five services, Postgres, Redis and Kafka, and it's built to teach backend engineering from the basics up to the distributed-systems topics that senior and staff interviews focus on: **concurrency, latency, distributed systems and large-scale data**.

Everything here runs, has tests, and was measured against real Postgres 16, Redis 7 and Kafka 3.7. The learning path is in **[docs/LEARNING.md](docs/LEARNING.md)**.


> **New to backend?** Read [docs/BACKEND-BASICS.md](../docs/BACKEND-BASICS.md) first: HTTP, status codes, SQL, transactions, concurrency, idempotency, caching and events, explained from zero.

## Architecture

```
                    ┌──────────────────────────── gateway :3000 ───────────────────────────┐
  client ──HTTP──▶  │ request id · time budget · load shedding · Redis rate limit · cache   │
                    │ circuit breaker + timeout + safe retries around every ledger call      │
                    └───────────────────────────────┬──────────────────────────────────────┘
                                                    │ HTTP (x-request-id, x-request-deadline)
                    ┌──────────────── ledger :3001 ─▼──────────────────────────────────────┐
                    │ ONE Postgres transaction per transfer:                                 │
                    │ idempotency check → lock accounts in id order → validate →             │
                    │ double-entry rows + balances → event into OUTBOX table                 │
                    └───────────────────────────────┬──────────────────────────────────────┘
                                         Postgres   │  LISTEN/NOTIFY wakes the relay
                    ┌──────────── outbox-relay ─────▼────┐
                    │ FOR UPDATE SKIP LOCKED → Kafka      │──▶ topic ledger.transfers (6 partitions, key = account)
                    └─────────────────────────────────────┘          │                     │
                                              consumer group notifier ▼                     ▼ consumer group risk
                                   ┌──────────── notifier ───────────┐   ┌─────────────── risk ───────────────┐
                                   │ idempotent (processed_events)    │   │ sliding-window velocity in Redis    │
                                   │ retries, then DLQ topic          │   │ (Lua), one alert per window         │
                                   └──────────────────────────────────┘   └──────────────▶ topic risk.alerts ──┘
```

| Service | Role | Main lessons |
|---|---|---|
| `gateway` | Public API | Rate limiting (distributed), load shedding, deadlines, circuit breaker, retries, caching, fan-out |
| `ledger` | Owns accounts and money | Transactions, row locking, deadlock avoidance, idempotency, double-entry, keyset pagination |
| `outbox-relay` | Postgres → Kafka | Transactional outbox, at-least-once, `SKIP LOCKED` work sharing, LISTEN/NOTIFY |
| `notifier` | Kafka consumer | Idempotent consumer, retries with backoff, dead-letter queue, partition concurrency |
| `risk` | Kafka consumer | Stream processing, sliding windows in Redis, event time, fan-out via consumer groups |

## Run it

You need Node ≥ 22.18, which runs TypeScript directly with no build step, plus Postgres, Redis and Kafka.

With Docker (Docker files written but **not tested here**, because there was no Docker daemon):

```bash
docker compose up --build
```

Without Docker (how this project was developed and measured), with local Postgres, Redis and Kafka:

```bash
npm install
npm run start:all
```

`start:all` runs the migrations, creates the topics, starts all five services, and shuts them all down gracefully on Ctrl+C.

Try it:

```bash
curl -s -XPOST localhost:3000/v1/accounts -H 'content-type: application/json' -d '{"owner":"alice","currency":"EUR","initialBalanceCents":10000}'
```

```bash
curl -s -XPOST localhost:3000/v1/transfers -H 'content-type: application/json' -H 'idempotency-key: my-unique-key-1' -d '{"fromAccount":"<id>","toAccount":"<id>","amountCents":2500,"currency":"EUR"}'
```

## Tests

```bash
npm run typecheck
npm run test:unit
npm run test:integration
```

- **54 tests in total.**
- **28 unit tests** cover every resilience primitive, using fake clocks where time matters.
- **26 integration tests** run against real Postgres, Redis and Kafka. Among other things they prove:
  - 300 concurrent random transfers keep the total money unchanged, never go negative, and the ledger entries explain every balance;
  - 20 concurrent requests with one idempotency key move money exactly once;
  - opposite-direction transfers don't deadlock;
  - outbox → Kafka → notifier applies a duplicate publish only once;
  - 4 relays in parallel publish 1,000 events exactly once;
  - the circuit breaker, timeouts, load shedding and safe retries all hold up against a misbehaving fake ledger.

## Measured results

On a 4-core cloud VM, all services and infrastructure ran on the same machine.

**Load test** (`node bench/load.ts 50 15`: 50 concurrent users for 15 s through the gateway):

| Endpoint | Requests | p50 | p95 | p99 |
|---|---|---|---|---|
| GET overview (cached, 2 calls in parallel) | 11,190 | 26.9 ms | 62.2 ms | 91.7 ms |
| GET account | 5,739 | 25.1 ms | 50.1 ms | 67.7 ms |
| POST transfer (full transaction + outbox) | 5,592 | 43.5 ms | 77.3 ms | 104.6 ms |

Throughput was **1,501 requests/s** with zero errors. After the run:
- the total balance was exactly the starting amount;
- no account was negative;
- the ledger entries summed to 0;
- all 5,592 outbox events were published and processed.

**Large data** (1,000,000 transactions, 61 MB CSV):

| Job | Result |
|---|---|
| Generate CSV with backpressure | 1.7 s, 574k rows/s |
| Stream into Postgres with `COPY` | 999,980 rows in 11.4 s (88k rows/s); the 20 broken rows were rejected with reasons |
| Aggregate with worker threads | 1 worker: 1,380 ms. 4 workers: 574 ms |
| 50 rows at depth 900,000 | `OFFSET`: 59.9 ms. Keyset: 0.42 ms |

**Concurrency demos** (`src/learn/`):
- **Race conditions:** a naive read-modify-write let 100 of 100 withdrawals "succeed" against a balance of 50. A conditional UPDATE, `FOR UPDATE` and optimistic locking each let exactly 50 through.
- **Event loop:** one synchronous hash loop blocked it for 575 ms, the thread-pool version for 0 ms.

## Bugs the tests found while building this

These make good interview stories. Each one is fixed and explained in a comment at the fix.

1. **Retrying an open circuit.** The HTTP client retried `CircuitOpenError` and slept between attempts, which threw away the fast failure the breaker exists to give. Fixed in `src/lib/http/client.ts`.
2. **Check, then `await`, then act.** The gateway checked the in-flight count, then awaited the rate limiter, then incremented the count. Every request that arrived during the `await` got in, so load shedding never triggered. Fixed in `src/services/gateway/app.ts`.
3. **The API's timeout killed the batch job.** The pool's 5 s `statement_timeout` (right for API requests) cancelled the bulk `COPY` at row 463,828. Fixed in `src/jobs/import-transactions.ts`.
4. **Upstream errors reported as our own.** A ledger 500 after retries surfaced as a gateway 500. It's now a 502 Bad Gateway, or the ledger's own 503. Fixed in `src/lib/http/server.ts`.

## Layout

```
src/
  lib/                     shared building blocks (each file explains its pattern at the top)
    resilience/            timeout, retry, circuitBreaker, bulkhead, singleflight, hedge
    http/                  server (ids, deadlines, metrics, health, errors), resilient client
    db.ts  redis.ts  kafka.ts  cache.ts  rateLimit.ts  consistentHash.ts  pagination.ts
    config.ts  context.ts  logger.ts  metrics.ts  shutdown.ts  errors.ts
  services/                gateway, ledger, outbox-relay, notifier, risk (each: logic + main.ts)
  jobs/                    generate / import / aggregate 1M rows, pagination benchmark
  learn/                   runnable demos: event loop, promise concurrency, races, tail latency
  scripts/                 migrate (advisory lock), create-topics, run-all
migrations/                SQL schema
test/unit, test/integration
bench/load.ts              load generator with latency percentiles
```

## What a real deployment would add

These are left out on purpose, but you should be able to explain each one:
- authentication (JWT or OAuth at the gateway, mTLS between services);
- secrets management;
- OpenTelemetry tracing (the request id and context propagation here is the core of it);
- Postgres read replicas and partitioned tables for the ledger;
- a schema registry for events;
- Kubernetes manifests with readiness and liveness probes (the endpoints exist);
- CI running the integration suite against service containers.
