import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker, CircuitOpenError } from '../../src/lib/resilience/circuitBreaker.ts';

function setup() {
  let now = 0;
  const breaker = new CircuitBreaker({ name: 'test', windowSize: 10, minimumCalls: 4, failureRateThreshold: 0.5, resetTimeoutMs: 1000, now: () => now });
  return { breaker, advance: (ms: number) => { now += ms; } };
}
const ok = () => Promise.resolve('ok');
const fail = () => Promise.reject(new Error('down'));

test('stays closed below the minimum number of calls', async () => {
  const { breaker } = setup();
  for (let i = 0; i < 3; i++) await assert.rejects(breaker.execute(fail));
  assert.equal(breaker.getState(), 'closed');
});

test('opens when the failure rate reaches the threshold, then fails fast', async () => {
  const { breaker } = setup();
  await breaker.execute(ok);
  await breaker.execute(ok);
  await assert.rejects(breaker.execute(fail));
  await assert.rejects(breaker.execute(fail)); // 2 of 4 = 50%
  assert.equal(breaker.getState(), 'open');
  let called = false;
  await assert.rejects(breaker.execute(async () => { called = true; }), CircuitOpenError);
  assert.equal(called, false, 'the dependency is not called while open');
});

test('half-open after the reset timeout: success closes it', async () => {
  const { breaker, advance } = setup();
  for (let i = 0; i < 4; i++) await assert.rejects(breaker.execute(fail));
  advance(1000);
  assert.equal(breaker.getState(), 'half_open');
  await breaker.execute(ok);
  assert.equal(breaker.getState(), 'closed');
});

test('half-open: a failed trial opens it again', async () => {
  const { breaker, advance } = setup();
  for (let i = 0; i < 4; i++) await assert.rejects(breaker.execute(fail));
  advance(1000);
  await assert.rejects(breaker.execute(fail));
  assert.equal(breaker.getState(), 'open');
});

test('half-open lets only one trial call through at a time', async () => {
  const { breaker, advance } = setup();
  for (let i = 0; i < 4; i++) await assert.rejects(breaker.execute(fail));
  advance(1000);
  let release!: () => void;
  const trial = breaker.execute(() => new Promise<void>((r) => { release = r; }));
  await assert.rejects(breaker.execute(ok), CircuitOpenError);
  release();
  await trial;
  assert.equal(breaker.getState(), 'closed');
});

test('errors that are not failures (e.g. 404) do not open the circuit', async () => {
  const breaker = new CircuitBreaker({ name: 'x', minimumCalls: 2, isFailure: (e) => (e as Error).message !== 'not found' });
  for (let i = 0; i < 10; i++) await assert.rejects(breaker.execute(() => Promise.reject(new Error('not found'))));
  assert.equal(breaker.getState(), 'closed');
});
