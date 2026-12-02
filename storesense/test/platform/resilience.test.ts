import assert from "node:assert/strict";
import { test } from "node:test";
import { TtlLruCache } from "../../src/platform/cache.js";
import { TokenBucketLimiter } from "../../src/platform/rateLimit.js";
import { CircuitBreaker } from "../../src/platform/resilience/circuitBreaker.js";
import { BreakerOpenError, sleep, TimeoutError } from "../../src/platform/resilience/errors.js";
import { retry } from "../../src/platform/resilience/retry.js";
import { withTimeout } from "../../src/platform/resilience/timeout.js";

test("retry: retries transient errors, gives up on non-retryable ones", async () => {
  let n = 0;
  assert.equal(await retry(async () => { if (++n < 3) throw new Error("flaky"); return "ok"; }, { retries: 5, baseMs: 1 }), "ok");
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(retry(async () => { m++; throw Object.assign(new Error("bad request"), { status: 400 }); },
    { retries: 5, baseMs: 1, isRetryable: e => (e as { status: number }).status >= 500 }));
  assert.equal(m, 1);
});

test("timeout: rejects with TimeoutError and aborts the work's signal", async () => {
  let aborted = false;
  await assert.rejects(withTimeout(async signal => {
    signal.addEventListener("abort", () => (aborted = true));
    await sleep(1_000, signal);
  }, 20), TimeoutError);
  assert.ok(aborted);
  assert.equal(await withTimeout(async () => 7, 50), 7);
});

test("circuit breaker: opens on failure rate, fails fast, half-opens, closes on success", async () => {
  let now = 0;
  const states: string[] = [];
  const cb = new CircuitBreaker("dep", { windowSize: 4, minCalls: 4, failureRate: 0.5, openMs: 1_000, now: () => now, onStateChange: (_f, t) => states.push(t) });
  const fail = () => cb.exec(async () => { throw new Error("down"); });
  for (let i = 0; i < 4; i++) await fail().catch(() => {});
  assert.equal(cb.current, "OPEN");
  let called = false;
  await assert.rejects(cb.exec(async () => { called = true; }), BreakerOpenError);
  assert.equal(called, false); // fail fast: dependency not touched
  now = 1_000;
  assert.equal(cb.current, "HALF_OPEN");
  await cb.exec(async () => "ok");
  assert.equal(cb.current, "CLOSED");
  assert.deepEqual(states, ["OPEN", "HALF_OPEN", "CLOSED"]);
});

test("TTL LRU cache: expiry, LRU eviction, stampede protection", async () => {
  let now = 0;
  const c = new TtlLruCache<number>(2, 100, () => now);
  c.set("a", 1); c.set("b", 2); c.get("a"); c.set("c", 3);   // b is least recently used
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  now = 200;
  assert.equal(c.get("a"), undefined);                        // expired
  let loads = 0;
  const vals = await Promise.all(Array.from({ length: 20 }, () => c.getOrLoad("x", async () => { loads++; await sleep(5); return 9; })));
  assert.equal(loads, 1);
  assert.ok(vals.every(v => v === 9));
});

test("token bucket: allows a burst, then limits to the refill rate", () => {
  let now = 0;
  const rl = new TokenBucketLimiter(3, 1, 100, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => rl.take("ip").ok), [true, true, true, false]);
  assert.ok(rl.take("ip").retryAfterMs > 0);
  assert.equal(rl.take("other").ok, true); // per-key buckets
  now = 1_000;
  assert.equal(rl.take("ip").ok, true);    // one token refilled
});
