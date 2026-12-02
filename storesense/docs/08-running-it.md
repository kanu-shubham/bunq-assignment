# 8. Running it

All commands run from the `storesense/` directory. Node 22+.

```bash
npm install
```

## Level 1: everything in one process, no infrastructure

```bash
npm start
```

Open http://localhost:3000. In-memory bus and in-memory storage, same services and same code paths. Good for learning the flow and for the dashboard demo.

## Level 2: real Kafka, Postgres and Debezium, no Docker

Needs Postgres 16 binaries and Java 17+ installed. The script downloads Kafka 4.3.2 and Debezium 3.7.1 into `.local/` (git-ignored).

```bash
scripts/infra/local.sh start
```

Then every service as its own process (logs in `.local/logs/<service>.log`):

```bash
scripts/run-services.sh start
```

```bash
scripts/run-services.sh status
```

Stop the services (gracefully) and then the infrastructure:

```bash
scripts/run-services.sh stop
```

```bash
scripts/infra/local.sh stop
```

Use the polling CDC instead of Debezium:

```bash
CDC=simulated scripts/run-services.sh start
```

Restart one service (rolling restart):

```bash
scripts/run-services.sh stop query-api
```

```bash
scripts/run-services.sh start query-api
```

## Level 3: Docker Compose

```bash
docker compose up --build
```

Add Prometheus on :9090:

```bash
docker compose --profile observability up --build
```

Scale a stateless consumer:

```bash
docker compose up --scale normaliser=3
```

## Tests

Unit, integration and in-memory contract tests:

```bash
npm test
```

The same plus the Postgres contract tests (needs Level 2 infra; uses the `storesense_test` database):

```bash
psql -h localhost -U postgres -c "CREATE DATABASE storesense_test OWNER storesense"
```

```bash
npm run test:pg
```

## Load test with exactly-once verification (Level 2 running)

```bash
npx tsx scripts/loadgen.ts --rate 5000 --seconds 20 --devices 50000 --dup 0.02 --verify
```

## Benchmarks

```bash
npx tsx scripts/bench/batching.ts
```

```bash
npx tsx scripts/bench/eventLoop.ts
```

```bash
npx tsx scripts/bench/eventLoop.ts --heavy
```

## Chaos scenarios (Level 2 running)

```bash
scripts/chaos.sh crash
```

```bash
scripts/chaos.sh db-outage
```

```bash
scripts/chaos.sh upstream
```

## Useful inspection commands

```bash
curl -s localhost:3000/api/snapshot | head -c 600
```

```bash
curl -s localhost:3013/metrics | grep eventloop
```

```bash
curl -s localhost:8083/connectors/storesense-devices/status
```

```bash
.local/kafka_2.13-4.3.2/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --all-groups
```

```bash
psql -h localhost -U storesense -d storesense -c "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) FROM pg_replication_slots"
```

## API cheat sheet (through the gateway on :3000)

| Method & path | What |
|---|---|
| `GET /api/stream` | SSE: live snapshot every second |
| `GET /api/snapshot` | Same, once |
| `GET /api/devices/:id` | Device detail (read model) |
| `GET /api/devices/:id/series?range=15m\|1h\|6h\|24h\|7d` | Chart data, raw or rollups |
| `GET /api/devices/:id/history?from&to&limit&cursor` | Raw rows, keyset-paginated |
| `GET /api/devices/:id/export.csv?from&to` | Streaming CSV |
| `GET /api/stores/:id/stats?range=1h` | Cached aggregates |
| `POST /api/commands` (+ `Idempotency-Key`) | Send DEFROST / REBOOT / SET_MAX_TEMP |
| `GET /api/commands/:id` | Command status |
| `GET /api/admin/devices/:id` | Device row + `ETag` |
| `PATCH /api/admin/devices/:id` (+ `If-Match`) | Change threshold (optimistic concurrency) |
| `POST /api/chaos` | Fault injection: `wan-down/up`, `degrade`, `fail`, `kill`, `heal`, `garbage` |
