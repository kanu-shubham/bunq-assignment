# 6. Data at scale

## Start with the math

Design assumptions: 50,000 devices, one reading every 30 s, ~400 bytes each.

| Quantity | Calculation | Result |
|---|---|---|
| Average rate | 50,000 / 30 s | ~1,667 rows/s |
| Rows per day | 1,667 × 86,400 | ~144 million |
| Raw bytes per day | 144 M × 400 B | ~58 GB |
| Kafka, 7 days × 3 replicas | 58 × 7 × 3 | ~1.2 TB |
| Design peak | stores reconnecting after an outage flush buffers | ~10× average |

Measured: this codebase sustained ~4,700 rows/s into partitioned Postgres on one 4-core VM, with every service in its own process. That covers the average with headroom, but not the 10× peak in one database. The usual next steps are in "Beyond one Postgres" below.

## Partitioned tables

`migrations/003_telemetry.sql`: `telemetry` is `PARTITION BY RANGE (ts)`, one partition per day.

- **Retention is a `DROP TABLE`:** instant, and no bloat. `DELETE` of 144 M rows is slow, generates huge WAL, and leaves dead tuples for vacuum.
- **Partition pruning:** a query with a time filter only touches the relevant days.
- **Create partitions ahead of time** (`maintainPartitions` in `src/data/pg/telemetry.ts`): if a day's rows land in the default partition first, creating that day's partition later fails.
- **The primary key must include the partition key:** `(device_id, ts, event_id)`. It's also the index for "one device, time range" queries.

## Batch inserts with `unnest`

```sql
INSERT INTO telemetry (...)
SELECT * FROM unnest($1::text[], $2::timestamptz[], ..., $8::boolean[])
ON CONFLICT DO NOTHING
```

8 parameters for any number of rows (a `VALUES` list needs 8 × N and hits the 65,535 parameter limit). Measured: 118× faster than row-by-row (chapter 4).

## Exactly-once aggregates in one statement

The rollups (`telemetry_1m`) must not double-count when Kafka redelivers a batch. The sink does it in **one atomic statement** with data-modifying CTEs:

```sql
WITH ins AS (
  INSERT INTO telemetry ... ON CONFLICT DO NOTHING
  RETURNING device_id, ts, ...            -- only rows that were really new
), roll AS (
  INSERT INTO telemetry_1m ...
  SELECT ... FROM ins GROUP BY device_id, date_trunc('minute', ts)
  ON CONFLICT (device_id, bucket) DO UPDATE SET n = t.n + EXCLUDED.n, ...
)
SELECT count(*) FROM ins
```

A redelivered batch inserts zero rows, so it adds zero to the rollups. **Tested** (`test/data/repos.test.ts`: rollup counts are `[3, 1]`, not `[6, 2]`) and **measured under chaos** (rollup totals matched raw row counts after `kill -9`).

## Keyset pagination

```sql
WHERE device_id = $1 AND (ts, event_id) < ($cursor_ts, $cursor_id)
ORDER BY ts DESC, event_id DESC LIMIT 500
```

- `OFFSET 100000` reads and discards 100,000 rows on every request, so deep pages get slower and slower. Keyset seeks straight to the position in the index.
- Stable under inserts: new rows don't shift pages.
- The cursor is opaque (`base64("ts|eventId")`); clients can't build invalid ones.
- **Test:** walking all pages returns every row exactly once, in order.

## Downsampling: pick the resolution by range

`GET /api/devices/:id/series?range=...` (`src/services/query-api/service.ts`):
- ≤ 1 h → raw readings
- longer → rollups bucketed so the chart gets ~300 points (`date_bin` over `telemetry_1m`)

A 7-day chart costs the same as a 15-minute one. In a time-series database (TimescaleDB continuous aggregates, ClickHouse materialized views) this is a built-in feature; here it's explicit so you can see it.

## Streaming exports

`GET /api/devices/:id/export.csv`: a Postgres **server-side cursor** (`DECLARE ... CURSOR`, `FETCH 2000`) feeding an HTTP response that respects backpressure. Memory stays constant whether you export 1,000 or 100 million rows. If the client disconnects, the loop stops and the cursor closes.

## Connection pools

`src/platform/db/pool.ts`:
- Small pools (10). 10 services × 3 replicas × 20 connections = 600, past most Postgres `max_connections`. Large fleets put **PgBouncer** in front.
- `db_pool_connections{state="waiting"}` > 0 for long means the pool is too small or queries are too slow.
- `application_name` per service shows up in `pg_stat_activity`, so you can tell who runs that slow query.

## Cheap counts

`count(*)` on a 1-billion-row table is a full scan. `pg_class.reltuples` (the planner's estimate, kept fresh by autovacuum and ANALYZE) is free and good enough for dashboards (`count()` in `src/data/pg/telemetry.ts`).

## Beyond one Postgres (what you'd do next)

| Pressure | Option |
|---|---|
| Ingest past one node's write rate | Shard by device hash (Citus), or a columnar time-series store (TimescaleDB, ClickHouse) |
| Storage cost | Compression (Timescale/ClickHouse ~10×), cold data to object storage (Parquet on S3) |
| Long Kafka retention | Tiered storage (old segments on S3) |
| Analytics queries hurting OLTP | Read replicas, or stream to a warehouse |
| Peak 10× bursts | Kafka absorbs them; the sink drains at its own pace (lag is the buffer) |
