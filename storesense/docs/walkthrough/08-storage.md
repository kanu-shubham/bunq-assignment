# 8. Storage: writing telemetry exactly once

Files:
- `src/services/telemetry-store/service.ts`: the Kafka → Postgres sink
- `src/data/pg/telemetry.ts`: the SQL (batch insert, rollups, pagination, export, partitions)
- `migrations/003_telemetry.sql`: the tables

Readings arrive from `telemetry.clean`, possibly duplicated (at-least-once), possibly in bursts of thousands after a store outage. This chapter stores each one **exactly once**, fast, in a table that can grow by about 144 million rows a day.

**One bug was fixed while writing this chapter:** one failed partition stopped the others from being created (lines 118–133).

## The sink service (`telemetry-store/service.ts`)

```ts
35 await maintain(); // today's and tomorrow's partitions exist before the first insert
36 const timer = setInterval(maintain, 3_600_000);
37 rt.lifecycle.onShutdown("partition-maintenance", () => clearInterval(timer));
```

- **Beginner:** before writing anything, make sure the tables for today and the next days exist. Check again every hour.
- **Staff:** the hourly check is cheap and **idempotent**, so it's safe from several instances at once. Clearing the timer on shutdown matters: a live `setInterval` keeps a Node process from exiting.

```ts
39 await bus.subscribeBatch<CleanReading>(TOPICS.telemetryClean.name, "telemetry-store", async batch => {
40   const readings = batch.map(m => m.value).filter((v): v is CleanReading => v !== null);
41   if (!readings.length) return;
```

- **Beginner:** read clean readings from Kafka in batches (up to 1,000), skipping empty messages.
- **Staff:** the `(v): v is CleanReading` type guard tells TypeScript the `null`s are gone, so the code after it is fully typed. The batch size (`SINK_BATCH_SIZE`) comes from the benchmark: 1,000 rows per statement reached about 70,000 rows/s, versus 689 rows/s for one row per statement.

```ts
43 const { inserted } = await retry(() => repos.telemetry.insertBatch(readings), {
44   retries: 5, baseMs: 200, maxMs: 5_000,
45   isRetryable: e => TRANSIENT.has((e as { code?: string }).code ?? ""),
46   onRetry: (err, attempt, delay) => log.warn("insert failed, retrying", { ... }),
47 });
```

- **Beginner:** insert the batch. If the database has a temporary problem, wait and try again, up to 5 times.
- **Staff:**
  - **Only transient errors are retried:** connection refused or reset, "server shutting down" (`57P01`), "too many connections" (`53300`), serialization failures and deadlocks. A constraint violation or a type error would fail the same way every time, so retrying it is pointless.
  - **Backpressure for free.** If all retries fail, the handler throws, the Kafka offset isn't committed, the consumer stops progressing, and lag grows **in Kafka**, which is built to hold days of data. The sink never buffers in memory. **Measured:** with Postgres down for 15 seconds under load, the sink retried 164 times, and every reading was stored exactly once after Postgres came back.
  - Retrying is safe **only because `insertBatch` is idempotent** (next section).

```ts
50 rows.inc({ result: "inserted" }, inserted);
51 rows.inc({ result: "duplicate" }, readings.length - inserted);
```

- **Beginner:** count how many rows were new and how many were duplicates.
- **Staff:** the duplicate rate is a useful health signal. Near zero is normal; a sudden jump means redelivery (a consumer crash loop, or a rebalance storm).

## One statement, exactly once (`pg/telemetry.ts` lines 19–45)

This is the most important SQL in the project. Read it top to bottom.

```sql
20 WITH ins AS (
21   INSERT INTO telemetry (device_id, ts, event_id, store_id, temp_c, power_w, compressor_on, door_open)
22   SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::real[], $6::real[], $7::boolean[], $8::boolean[])
23   ON CONFLICT DO NOTHING
24   RETURNING device_id, ts, store_id, temp_c, power_w, compressor_on
```

- **Beginner:** insert all the readings at once. Skip any that are already in the table. Give back the ones that were really inserted.
- **Staff:**
  - **`unnest` with arrays:** 8 parameters (one array per column) for *any* number of rows. A classic `VALUES (...), (...)` needs 8 × N parameters, hits Postgres's 65,535-parameter limit at about 8,000 rows, and produces a different SQL text for every batch size (so it can't be prepared once).
  - **`ON CONFLICT DO NOTHING`** uses the primary key `(device_id, ts, event_id)`: a reading Kafka delivers twice is silently skipped.
  - **`RETURNING` only returns rows that were actually inserted**, not the skipped duplicates. That's what makes the next step correct.

```sql
25 ), roll AS (
26   INSERT INTO telemetry_1m AS t (device_id, bucket, store_id, n, temp_sum, temp_n, temp_min, temp_max, power_sum, power_n, on_count)
27   SELECT device_id, date_trunc('minute', ts), min(store_id), count(*),
28          coalesce(sum(temp_c), 0), count(temp_c), min(temp_c), max(temp_c),
29          coalesce(sum(power_w), 0), count(power_w), count(*) FILTER (WHERE compressor_on)
30   FROM ins GROUP BY 1, 2 ORDER BY 1, 2
```

- **Beginner:** from the newly inserted rows only, calculate one summary per device per minute: how many readings, their sum, minimum and maximum, and how often the compressor was on.
- **Staff:**
  - **The summary is built from `ins`, the new rows only.** A redelivered batch inserts zero rows, so it adds zero to the summaries. Doing the summary in a separate query from the input batch would count duplicates twice. That's an **exactly-once effect built on at-least-once delivery**, inside one atomic statement.
  - **Store sums and counts, not averages.** An average of averages is wrong when groups have different sizes; `sum / count` can be combined correctly across any time range (`avg = Σsum / Σcount`).
  - `count(temp_c)` counts non-null values only (meters have no temperature); `count(*) FILTER (WHERE …)` counts matching rows without a `CASE`.
  - **`ORDER BY 1, 2` gives a consistent lock order.** Two batches upserting the same summary rows in different orders can deadlock (each holds a row the other needs). Sorting makes every transaction lock rows in the same order.

```sql
31   ON CONFLICT (device_id, bucket) DO UPDATE SET
32     n = t.n + EXCLUDED.n,
33     temp_sum = t.temp_sum + EXCLUDED.temp_sum, temp_n = t.temp_n + EXCLUDED.temp_n,
34     temp_min = LEAST(t.temp_min, EXCLUDED.temp_min), temp_max = GREATEST(t.temp_max, EXCLUDED.temp_max),
```

- **Beginner:** if a summary for that device and minute already exists, add the new numbers to it, and keep the lower minimum and the higher maximum.
- **Staff:** an **upsert**: insert-or-update in one atomic step, with no read-then-write race. `EXCLUDED` is the row we tried to insert. `LEAST`/`GREATEST` ignore `NULL`, so a meter's empty temperature doesn't erase a real minimum.

```sql
39 SELECT count(*) AS inserted FROM ins
```

- **Beginner:** report how many rows were new.
- **Staff:** Postgres runs **every data-changing CTE exactly once**, even if the final `SELECT` doesn't read it. The whole statement is **one implicit transaction**: the raw rows and the summaries commit together or not at all. **Proven twice:** the contract test (a redelivered batch leaves the summary counts at `[3, 1]`, not `[6, 2]`), and the `kill -9` chaos test (summary totals matched raw row counts exactly).

## Reading history: keyset pagination (lines 48–66)

```sql
53 SELECT ts, event_id, temp_c, power_w FROM telemetry
54 WHERE device_id = $1 AND ts >= $2 AND ts < $3
56   AND ($4::timestamptz IS NULL OR (ts, event_id) < ($4, $5))
57 ORDER BY ts DESC, event_id DESC LIMIT $6
```

- **Beginner:** get one device's readings in a time range, newest first, one page at a time. To get the next page, ask for rows older than the last one you saw.
- **Staff:**
  - **Keyset (seek) pagination instead of `OFFSET`.** `OFFSET 100000` makes Postgres read and throw away 100,000 rows on every request, so page 1,000 is a thousand times slower than page 1. Here the condition jumps straight to the right place in the primary-key index: every page costs the same.
  - **The row comparison `(ts, event_id) < (…)` handles ties.** Two readings with the same timestamp would be skipped or repeated with `ts < …` alone. The test walks every page and gets every row exactly once.
  - **`$4 IS NULL OR …`**: one query covers the first page (no cursor) and the rest.
  - The cursor sent to the client is opaque (`base64("ts|eventId")`, see `src/data/types.ts`), so clients can't depend on its structure, and you can change it later.

## Streaming export: constant memory (lines 95–115)

```ts
96  const { client, release } = await checkout(pool);
99  await client.query("BEGIN READ ONLY");
100 await client.query(`DECLARE export_cur NO SCROLL CURSOR FOR SELECT ... ORDER BY ts`, [...]);
103 for (;;) {
104   const r = await client.query(`FETCH ${Math.max(1, Math.floor(o.chunk))} FROM export_cur`);
105   if (!r.rows.length) break;
106   yield r.rows.map(...);
107 }
```

- **Beginner:** open a database cursor (a bookmark into the query's results) and read 2,000 rows at a time, handing each chunk to the caller before reading the next.
- **Staff:**
  - A plain `SELECT` loads **all** rows into Node's memory. Exporting a year of data would crash the process. A **server-side cursor** keeps the result on the database server and fetches it chunk by chunk.
  - **`async function*` (an async generator) plus `yield`** is the cleanest way to produce a stream in modern JavaScript. The caller writes each chunk to the HTTP response and **waits for the socket to drain** before asking for the next (chapter 9), so the database is read only as fast as the user downloads. That's backpressure from the browser all the way to Postgres.
  - A cursor only lives inside a transaction, hence `BEGIN`; `READ ONLY` documents and enforces that intent.
  - `FETCH ${…}` is the one place a number is put into SQL text (`FETCH` can't take a `$1` parameter). `Math.floor` and `Math.max(1, …)` guarantee it's a positive integer, so nothing can be injected.
  - If the client disconnects, the caller stops iterating, the generator's `finally` runs, the transaction rolls back and the connection goes back to the pool. Nothing leaks.

## Partitions (lines 118–148)

```ts
121 const created: string[] = [], dropped: string[] = [], failed: string[] = [];
125 for (const d of [0, 1, 2, -1]) {
130   await pool.query(`CREATE TABLE ${name} PARTITION OF telemetry FOR VALUES FROM ('...') TO ('...')`);
133   if ((e as { code?: string }).code !== "42P07") failed.push(`${name}: ${(e as Error).message}`);
```

- **Beginner:** the big `telemetry` table is split into one smaller table per day. Create the tables for today and the next two days (and yesterday, if missing) before data arrives.
- **Staff:**
  - **Why partition at all?** Deleting a day of data (about 144 M rows) with `DELETE` is slow, writes huge amounts of WAL, and leaves dead rows for vacuum to clean. `DROP TABLE` on a daily partition is **instant**. Queries filtered by time only touch the relevant days (partition pruning).
  - **Create partitions in advance.** If rows for a day arrive before that day's partition exists, they go to the default partition. After that, Postgres **refuses** to create the day's partition, because the default partition already holds rows that belong in it.
  - **Fixed while writing this chapter.** The loop used to go yesterday → today → tomorrow and **throw** on the first failure. If yesterday's partition failed for exactly the reason above, today's and tomorrow's were never created, and all new data piled into the default partition: no pruning, no fast retention, and a slowly growing problem nobody notices. Now it does today and the future first, treats each partition independently, and **reports** failures (logged as errors) instead of stopping. **Lesson:** in a maintenance loop over independent items, one failure must not block the rest.
  - `42P07` ("already exists") is expected when two instances run maintenance at the same moment, so it's ignored.

```ts
143 if (Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) < cutoff.getTime()) { await pool.query(`DROP TABLE ${name}`); dropped.push(name); }
```

- **Beginner:** delete daily tables older than the retention period (7 days by default).
- **Staff:** `DROP TABLE ${name}` puts a name into SQL text (table names can't be parameters). It's safe because `name` comes from Postgres's own catalog **and** matched a strict regex (`^telemetry_y\d{4}m\d{2}d\d{2}$`) just before. **Never build SQL from user input this way.**

## Cheap counts (line 151)

```sql
SELECT coalesce(sum(reltuples), 0)::bigint AS n FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid WHERE i.inhparent = 'telemetry'::regclass
```

- **Beginner:** estimate how many rows the table has without counting them one by one.
- **Staff:** `count(*)` on a billion rows reads the whole table. `reltuples` is the planner's estimate, kept up to date by autovacuum and `ANALYZE`, and it's free. Good enough for a dashboard; use an exact count only when you need one.

## What a staff engineer would change at larger scale

| Pressure | Change |
|---|---|
| One Postgres can't take the 10× peak | TimescaleDB (automatic partitions, compression, continuous aggregates) or ClickHouse |
| Rollups for longer ranges | Add hourly/daily rollups built from the 1-minute ones |
| Many sink instances on one table | Shard by device hash, or route partitions to separate databases |
| Old data still needed for analytics | Export partitions to Parquet on object storage before dropping them |
