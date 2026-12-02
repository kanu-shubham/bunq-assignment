/**
 * TAIL LATENCY AT SCALE: why p99 matters more than the average, and how hedging helps.
 *
 * A backend answers in ~10 ms, but 1% of calls take ~200 ms (GC pause, slow disk,
 * noisy neighbour). If one user request fans out to N backends and waits for ALL,
 * it is slow whenever ANY of them is slow: P(slow) = 1 - 0.99^N.
 *
 * Run: node src/learn/04-tail-latency.ts      (pure simulation, deterministic)
 */
let seed = 1;
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const backend = () => (rand() < 0.01 ? 200 + rand() * 100 : 8 + rand() * 4);
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)]!;
const REQUESTS = 20_000;

console.log('Fan-out: one request waits for N parallel backend calls\n');
console.log('N       p50      p99    requests hit by a slow call');
for (const n of [1, 10, 100]) {
  const lat = Array.from({ length: REQUESTS }, () => Math.max(...Array.from({ length: n }, backend)));
  const slow = lat.filter((l) => l > 100).length / REQUESTS;
  console.log(`${String(n).padEnd(5)} ${pct(lat, 0.5).toFixed(0).padStart(5)} ms ${pct(lat, 0.99).toFixed(0).padStart(5)} ms   ${(slow * 100).toFixed(0)}%`);
}

// Hedging: if the call has not answered after 15 ms (~p95), send a second one; take the first.
const hedgedCall = () => {
  const first = backend();
  if (first <= 15) return { latency: first, extra: 0 };
  return { latency: Math.min(first, 15 + backend()), extra: 1 };
};
console.log('\nWith a hedge after 15 ms, N = 100:');
let extra = 0;
const hedged = Array.from({ length: REQUESTS }, () => Math.max(...Array.from({ length: 100 }, () => {
  const r = hedgedCall();
  extra += r.extra;
  return r.latency;
})));
console.log(`        ${pct(hedged, 0.5).toFixed(0).padStart(5)} ms ${pct(hedged, 0.99).toFixed(0).padStart(5)} ms   for ${(extra / (REQUESTS * 100) * 100).toFixed(1)}% extra backend calls`);
console.log(`
At N = 100, most requests hit at least one slow call: the 1% tail BECOMES the typical case.
Hedging (src/lib/resilience/hedge.ts) costs ~1% more load and removes most of the tail.`);
