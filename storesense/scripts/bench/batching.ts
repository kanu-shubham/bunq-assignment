/**
 * Why batching matters: insert the same 20,000 rows with different batch sizes.
 *   DATABASE_URL=... npx tsx scripts/bench/batching.ts
 * Each statement is a network round trip + a transaction commit (an fsync).
 * Batch size 1 pays that 20,000 times; batch size 1,000 pays it 20 times.
 */
import { createRepos } from "../../src/data/index.js";
import type { CleanReading } from "../../src/domain/types.js";
import { createLogger } from "../../src/platform/log.js";
import { Registry } from "../../src/platform/metrics.js";

const url = process.env.DATABASE_URL ?? "postgres://storesense:storesense@localhost:5432/storesense";
const repos = await createRepos({ DATABASE_URL: url }, "bench", createLogger({ bench: true }), new Registry());
await repos.telemetry.maintainPartitions(7);
const N = 20_000;
console.log(`inserting ${N} rows per run\n batch size | seconds | rows/s`);
for (const size of [1, 10, 100, 1_000, 5_000]) {
  const runId = Math.random().toString(36).slice(2, 8);
  const now = Date.now() - 3_600_000;
  const rows: CleanReading[] = Array.from({ length: N }, (_, i) => ({ eventId: `b:${runId}:${i}`, deviceId: `bench-${i % 500}`, storeId: "bench", ts: now + i, tempC: -18, powerW: 400, compressorOn: true, doorOpen: false }));
  const t0 = performance.now();
  const total = size === 1 ? 2_000 : N; // batch size 1 is so slow we time 2,000 rows and extrapolate
  for (let i = 0; i < total; i += size) await repos.telemetry.insertBatch(rows.slice(i, Math.min(i + size, total)));
  const secs = (performance.now() - t0) / 1000;
  console.log(` ${String(size).padStart(10)} | ${secs.toFixed(2).padStart(7)} | ${Math.round(total / secs).toLocaleString().padStart(8)}${size === 1 ? "  (2,000 rows timed)" : ""}`);
}
await repos.close();
