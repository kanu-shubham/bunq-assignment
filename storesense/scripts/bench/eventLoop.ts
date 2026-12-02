/**
 * When do worker threads help? Score 50,000 device windows inline vs on a
 * worker pool while a probe timer that should fire every 2 ms (standing in for
 * "serve the next request") measures how late it fires. That lateness is
 * added to EVERY request the process is serving.
 *
 *   npx tsx scripts/bench/eventLoop.ts            # our real (cheap) model
 *   npx tsx scripts/bench/eventLoop.ts --heavy    # a model 20x more expensive
 *
 * Lessons it shows: inline blocks the loop for the whole job; workers keep the
 * loop responsive, but only pay off when CPU per byte is high, and only if you
 * avoid structured-clone costs (pack + transfer).
 */
import { WorkerPool } from "../../src/platform/concurrency/workerPool.js";
import { pack, type Packed } from "../../src/services/predictor/packing.js";
import type { ScoreResult } from "../../src/services/predictor/scoreWorker.js";

const heavy = process.argv.includes("--heavy");
if (heavy) process.env.SCORE_EXTRA_WORK = "1";
const { scorePacked } = await import("./heavyWorker.js");
const DEVICES = 50_000, CHUNK = 2_000;
const devices = Array.from({ length: DEVICES }, (_, d) => ({
  deviceId: `d${d}`, storeId: "s",
  w: Array.from({ length: 60 }, (_, i) => [i * 2_000, -20 + Math.random(), Math.random() < 0.5] as [number, number, boolean]),
}));

async function measure(label: string, work: () => Promise<unknown>) {
  let worst = 0, sum = 0, n = 0, expected = performance.now() + 2;
  const probe = setInterval(() => { const late = performance.now() - expected; worst = Math.max(worst, late); sum += late; n++; expected = performance.now() + 2; }, 2);
  const t0 = performance.now();
  await work();
  const ms = performance.now() - t0;
  await new Promise(r => setTimeout(r, 20)); // let the probe observe the end of any block
  clearInterval(probe);
  console.log(`${label.padEnd(30)} ${ms.toFixed(0).padStart(6)} ms total | probe lateness avg ${(sum / Math.max(1, n)).toFixed(1).padStart(5)} ms, worst ${worst.toFixed(0).padStart(5)} ms`);
}

console.log(`${heavy ? "HEAVY" : "cheap"} model, ${DEVICES} devices\n`);
await measure("inline (main thread)", async () => { scorePacked(pack(devices)); });
for (const size of [1, 2, 4]) {
  const pool = new WorkerPool<Packed, ScoreResult>(new URL("./heavyWorker.ts", import.meta.url), { size });
  await Promise.all(Array.from({ length: size }, () => pool.run(pack([])))); // warm up every worker
  await measure(`worker pool, ${size} thread(s)`, async () => {
    const jobs: Promise<ScoreResult>[] = [];
    for (let i = 0; i < devices.length; i += CHUNK) {
      const p = pack(devices.slice(i, i + CHUNK));
      jobs.push(pool.run(p, [p.data.buffer, p.lengths.buffer]));
      await new Promise(r => setImmediate(r)); // pack chunk by chunk, letting the loop breathe between
    }
    await Promise.all(jobs);
  });
  await pool.close();
}
