import type { CleanReading } from "../../domain/types.js";
import { checkout, type Pool } from "../../platform/db/pool.js";
import type { TelemetryRepo } from "../types.js";
import { decodeCursor, encodeCursor } from "../types.js";

const DAY = 86_400_000;
const partName = (d: Date) => `telemetry_y${d.getUTCFullYear()}m${String(d.getUTCMonth() + 1).padStart(2, "0")}d${String(d.getUTCDate()).padStart(2, "0")}`;
const dayStart = (ms: number) => new Date(Math.floor(ms / DAY) * DAY);

export function pgTelemetryRepo(pool: Pool): TelemetryRepo {
  return {
    async insertBatch(readings: CleanReading[]) {
      if (!readings.length) return { inserted: 0 };
      // ONE statement, atomic: insert raw rows (skipping duplicates), then fold
      // ONLY the rows that were really inserted into the 1-minute rollups.
      // A redelivered batch inserts nothing and therefore adds nothing to the
      // rollups: an exactly-once effect on top of at-least-once delivery.
      // ORDER BY in the upsert gives a consistent lock order (fewer deadlocks).
      const r = await pool.query<{ inserted: string }>(
        `WITH ins AS (
           INSERT INTO telemetry (device_id, ts, event_id, store_id, temp_c, power_w, compressor_on, door_open)
           SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::real[], $6::real[], $7::boolean[], $8::boolean[])
           ON CONFLICT DO NOTHING
           RETURNING device_id, ts, store_id, temp_c, power_w, compressor_on
         ), roll AS (
           INSERT INTO telemetry_1m AS t (device_id, bucket, store_id, n, temp_sum, temp_n, temp_min, temp_max, power_sum, power_n, on_count)
           SELECT device_id, date_trunc('minute', ts), min(store_id), count(*),
                  coalesce(sum(temp_c), 0), count(temp_c), min(temp_c), max(temp_c),
                  coalesce(sum(power_w), 0), count(power_w), count(*) FILTER (WHERE compressor_on)
           FROM ins GROUP BY 1, 2 ORDER BY 1, 2
           ON CONFLICT (device_id, bucket) DO UPDATE SET
             n = t.n + EXCLUDED.n,
             temp_sum = t.temp_sum + EXCLUDED.temp_sum, temp_n = t.temp_n + EXCLUDED.temp_n,
             temp_min = LEAST(t.temp_min, EXCLUDED.temp_min), temp_max = GREATEST(t.temp_max, EXCLUDED.temp_max),
             power_sum = t.power_sum + EXCLUDED.power_sum, power_n = t.power_n + EXCLUDED.power_n,
             on_count = t.on_count + EXCLUDED.on_count
           RETURNING 1
         )
         SELECT count(*) AS inserted FROM ins`,
        [
          readings.map(x => x.deviceId), readings.map(x => new Date(x.ts)), readings.map(x => x.eventId), readings.map(x => x.storeId),
          readings.map(x => x.tempC), readings.map(x => x.powerW), readings.map(x => x.compressorOn), readings.map(x => x.doorOpen),
        ],
      );
      return { inserted: Number(r.rows[0]!.inserted) };
    },

    async history(deviceId, o) {
      // Keyset (seek) pagination: "rows older than the last one I saw", using the
      // index directly. OFFSET 100000 would read and throw away 100,000 rows
      // every time, getting slower with every page.
      const c = o.cursor ? decodeCursor(o.cursor) : null;
      const r = await pool.query<{ ts: Date; event_id: string; temp_c: number | null; power_w: number | null }>(
        `SELECT ts, event_id, temp_c, power_w FROM telemetry
         WHERE device_id = $1 AND ts >= $2 AND ts < $3
           AND ($4::timestamptz IS NULL OR (ts, event_id) < ($4, $5))
         ORDER BY ts DESC, event_id DESC LIMIT $6`,
        [deviceId, new Date(o.from), new Date(o.to), c ? new Date(c.ts) : null, c?.eventId ?? null, o.limit],
      );
      const last = r.rows.at(-1);
      return {
        points: r.rows.map(x => ({ ts: x.ts.getTime(), tempC: x.temp_c, powerW: x.power_w })),
        nextCursor: r.rows.length === o.limit && last ? encodeCursor(last.ts.getTime(), last.event_id) : null,
      };
    },

    async rollups(deviceId, o) {
      const r = await pool.query<{ b: Date; n: string; avg_t: number | null; min_t: number | null; max_t: number | null; avg_p: number | null }>(
        `SELECT date_bin(make_interval(mins => $4), bucket, $2::timestamptz) AS b, sum(n) AS n,
                sum(temp_sum) / nullif(sum(temp_n), 0) AS avg_t, min(temp_min) AS min_t, max(temp_max) AS max_t,
                sum(power_sum) / nullif(sum(power_n), 0) AS avg_p
         FROM telemetry_1m WHERE device_id = $1 AND bucket >= $2 AND bucket < $3
         GROUP BY 1 ORDER BY 1`,
        [deviceId, new Date(o.from), new Date(o.to), o.bucketMinutes],
      );
      return r.rows.map(x => ({ ts: x.b.getTime(), n: Number(x.n), avgTempC: x.avg_t, minTempC: x.min_t, maxTempC: x.max_t, avgPowerW: x.avg_p }));
    },

    async storeStats(storeId, o) {
      const r = await pool.query<{ device_id: string; readings: string; avg_t: number | null; min_t: number | null; max_t: number | null; duty: number | null }>(
        `SELECT device_id, sum(n) AS readings, sum(temp_sum) / nullif(sum(temp_n), 0) AS avg_t, min(temp_min) AS min_t, max(temp_max) AS max_t,
                CASE WHEN sum(temp_n) > 0 THEN sum(on_count)::float / sum(n) END AS duty
         FROM telemetry_1m WHERE store_id = $1 AND bucket >= $2 AND bucket < $3
         GROUP BY device_id ORDER BY device_id`,
        [storeId, new Date(o.from), new Date(o.to)],
      );
      return r.rows.map(x => ({ deviceId: x.device_id, readings: Number(x.readings), avgTempC: x.avg_t, minTempC: x.min_t, maxTempC: x.max_t, dutyCycle: x.duty }));
    },

    async *exportRows(deviceId, o) {
      // A server-side cursor streams any number of rows with constant memory:
      // FETCH a chunk, hand it to the caller (who writes it to the HTTP response and
      // waits for the socket to drain), then fetch the next. If the client
      // disconnects, the caller stops iterating and `finally` closes everything.
      const { client, release } = await checkout(pool);
      let failure: unknown;
      try {
        await client.query("BEGIN READ ONLY");
        await client.query(
          `DECLARE export_cur NO SCROLL CURSOR FOR
           SELECT ts, event_id, temp_c, power_w FROM telemetry WHERE device_id = $1 AND ts >= $2 AND ts < $3 ORDER BY ts`,
          [deviceId, new Date(o.from), new Date(o.to)]);
        for (;;) {
          const r = await client.query<{ ts: Date; event_id: string; temp_c: number | null; power_w: number | null }>(`FETCH ${Math.max(1, Math.floor(o.chunk))} FROM export_cur`);
          if (!r.rows.length) break;
          yield r.rows.map(x => ({ ts: x.ts.getTime(), eventId: x.event_id, tempC: x.temp_c, powerW: x.power_w }));
        }
        await client.query("COMMIT");
      } catch (err) {
        failure = err;
        throw err;
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        release(failure);
      }
    },

    async maintainPartitions(retentionDays) {
      // Create tomorrow's partitions BEFORE data arrives (if rows for a day land in the
      // default partition first, creating that day's partition later fails).
      const created: string[] = [], dropped: string[] = [], failed: string[] = [];
      // Today and the future first (they matter most), yesterday last. Each partition is
      // independent: one failure (e.g. yesterday's rows already sit in the default
      // partition, so Postgres refuses) must not stop today's and tomorrow's from being created.
      for (const d of [0, 1, 2, -1]) {
        const start = dayStart(Date.now() + d * DAY);
        const name = partName(start);
        const exists = await pool.query("SELECT 1 FROM pg_class WHERE relname = $1", [name]);
        if (exists.rowCount) continue;
        try {
          await pool.query(`CREATE TABLE ${name} PARTITION OF telemetry FOR VALUES FROM ('${start.toISOString()}') TO ('${new Date(start.getTime() + DAY).toISOString()}')`);
          created.push(name);
        } catch (e) {
          if ((e as { code?: string }).code !== "42P07") failed.push(`${name}: ${(e as Error).message}`); // 42P07 = created concurrently
        }
      }
      // Retention by DROP: instant and leaves no bloat, unlike DELETE of millions of rows.
      const cutoff = dayStart(Date.now() - retentionDays * DAY);
      const parts = await pool.query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = 'telemetry' AND c.relname ~ '^telemetry_y\\d{4}m\\d{2}d\\d{2}$'`);
      for (const { name } of parts.rows) {
        const m = /y(\d{4})m(\d{2})d(\d{2})/.exec(name)!;
        if (Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) < cutoff.getTime()) { await pool.query(`DROP TABLE ${name}`); dropped.push(name); }
      }
      await pool.query("DELETE FROM telemetry_1m WHERE bucket < $1", [new Date(Date.now() - retentionDays * 4 * DAY)]); // rollups live longer
      return { created, dropped, failed };
    },

    async count() {
      // Exact count(*) on a huge table is a full scan; planner estimates are free.
      const r = await pool.query<{ n: string }>("SELECT coalesce(sum(reltuples), 0)::bigint AS n FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid WHERE i.inhparent = 'telemetry'::regclass");
      return Number(r.rows[0]!.n);
    },
  };
}
