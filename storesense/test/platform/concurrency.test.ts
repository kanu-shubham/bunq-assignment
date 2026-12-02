import assert from "node:assert/strict";
import { test } from "node:test";
import { Batcher } from "../../src/platform/concurrency/batcher.js";
import { KeyedExecutor } from "../../src/platform/concurrency/keyedExecutor.js";
import { Semaphore } from "../../src/platform/concurrency/semaphore.js";
import { SingleFlight } from "../../src/platform/concurrency/singleFlight.js";
import { WorkerPool } from "../../src/platform/concurrency/workerPool.js";
import { OverloadedError, sleep } from "../../src/platform/resilience/errors.js";

test("semaphore caps concurrency and rejects when its queue is full", async () => {
  const sem = new Semaphore(2, 1);
  let active = 0, peak = 0;
  const job = () => sem.run(async () => { active++; peak = Math.max(peak, active); await sleep(10); active--; });
  const a = job(), b = job(), c = job();          // 2 run, 1 waits
  await assert.rejects(job(), OverloadedError);   // queue (size 1) full -> fast rejection
  await Promise.all([a, b, c]);
  assert.equal(peak, 2);
  assert.equal(sem.inFlight, 0);
});

test("keyed executor: serial per key, parallel across keys, failures don't block the key", async () => {
  const ex = new KeyedExecutor(10);
  const log: string[] = [];
  const t = (k: string, id: string, ms: number, fail = false) => ex.run(k, async () => { await sleep(ms); log.push(id); if (fail) throw new Error("x"); });
  await Promise.allSettled([t("a", "a1", 30, true), t("a", "a2", 1), t("b", "b1", 5)]);
  assert.deepEqual(log, ["b1", "a1", "a2"]); // b didn't wait for a; a2 waited for a1 even though a1 failed
  assert.equal(ex.activeKeys, 0);
});

test("batcher flushes on size or time and resolves each caller", async () => {
  const flushed: number[][] = [];
  const b = new Batcher<number>({ maxSize: 3, maxWaitMs: 20, flush: async items => { flushed.push(items); } });
  await Promise.all([1, 2, 3, 4].map(i => b.add(i)));
  assert.deepEqual(flushed, [[1, 2, 3], [4]]); // 3 by size, 1 by timer
});

test("batcher propagates a flush failure to every caller in that batch", async () => {
  const b = new Batcher<number>({ maxSize: 2, maxWaitMs: 5, flush: async () => { throw new Error("db down"); } });
  const r = await Promise.allSettled([b.add(1), b.add(2)]);
  assert.ok(r.every(x => x.status === "rejected"));
});

test("batcher applies backpressure at maxPending", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const b = new Batcher<number>({ maxSize: 1, maxWaitMs: 1, maxPending: 2, flush: () => gate });
  void b.add(1); void b.add(2);
  let thirdAdded = false;
  const third = b.add(3).then(() => (thirdAdded = true));
  await sleep(20);
  assert.equal(b.pending, 2);       // the third caller is waiting for space, not buffered
  release();
  await third;
  assert.ok(thirdAdded);
});

test("single-flight collapses concurrent loads of the same key", async () => {
  const sf = new SingleFlight<number>();
  let calls = 0;
  const load = () => sf.do("k", async () => { calls++; await sleep(10); return 42; });
  const results = await Promise.all(Array.from({ length: 50 }, load));
  assert.equal(calls, 1);
  assert.ok(results.every(r => r === 42));
});

test("worker pool runs CPU work off the main thread, times out stuck tasks and recovers", async () => {
  const pool = new WorkerPool<{ n: number; hang?: boolean }, number>(new URL("../fixtures/sumWorker.ts", import.meta.url), { size: 2, taskTimeoutMs: 500 });
  try {
    const res = await Promise.all([10, 100, 1000].map(n => pool.run({ n })));
    assert.deepEqual(res, [45, 4950, 499500]);
    await assert.rejects(pool.run({ n: 1, hang: true }), /exceeded/);
    assert.equal(await pool.run({ n: 5 }), 10); // replacement worker serves the next task
  } finally {
    await pool.close();
  }
});
