/**
 * A small closed-loop load generator: C virtual users each send a request, wait for
 * the answer, send the next, for D seconds. Reports throughput and latency
 * percentiles per endpoint. (Use k6, wrk or autocannon for serious tests; this one
 * shows how they work.)
 *
 * Usage (system running via npm run start:all):
 *   node bench/load.ts [concurrency=50] [seconds=15] [gateway=http://localhost:3000]
 */
const concurrency = Number(process.argv[2] ?? 50);
const seconds = Number(process.argv[3] ?? 15);
const base = process.argv[4] ?? 'http://localhost:3000';
const headers = { 'content-type': 'application/json', 'x-api-key': `bench-${Date.now()}` };

async function json(path: string, init?: RequestInit) {
  const res = await fetch(base + path, { ...init, headers: { ...headers, ...(init?.headers as object) } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// Setup: 200 accounts with money.
const accounts: string[] = [];
for (let i = 0; i < 200; i++) {
  const { body } = await json('/v1/accounts', { method: 'POST', body: JSON.stringify({ owner: `bench-${i}`, currency: 'EUR', initialBalanceCents: 1_000_000 }) });
  accounts.push((body as { id: string }).id);
}
const pick = () => accounts[Math.floor(Math.random() * accounts.length)]!;

type Scenario = { name: string; weight: number; run: () => Promise<number> };
const scenarios: Scenario[] = [
  { name: 'GET  overview (cached)', weight: 50, run: async () => (await fetch(`${base}/v1/accounts/${pick()}/overview`, { headers })).status },
  { name: 'GET  account', weight: 25, run: async () => (await fetch(`${base}/v1/accounts/${pick()}`, { headers })).status },
  {
    name: 'POST transfer', weight: 25, run: async () => {
      const from = pick();
      let to = pick();
      while (to === from) to = pick();
      const res = await fetch(`${base}/v1/transfers`, {
        method: 'POST', headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ fromAccount: from, toAccount: to, amountCents: 1 + Math.floor(Math.random() * 500), currency: 'EUR' }),
      });
      await res.arrayBuffer();
      return res.status;
    },
  },
];
const totalWeight = scenarios.reduce((s, x) => s + x.weight, 0);
const choose = () => { let r = Math.random() * totalWeight; return scenarios.find((s) => (r -= s.weight) < 0)!; };

const latencies = new Map<string, number[]>(scenarios.map((s) => [s.name, []]));
const statuses = new Map<number, number>();
const end = Date.now() + seconds * 1000;

console.log(`Load: ${concurrency} concurrent users for ${seconds} s against ${base}\n`);
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (Date.now() < end) {
    const s = choose();
    const started = performance.now();
    let status = 0;
    try { status = await s.run(); } catch { status = -1; }
    latencies.get(s.name)!.push(performance.now() - started);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
}));

const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
let total = 0;
console.log('endpoint                  requests    p50      p95      p99      max');
for (const [name, xs] of latencies) {
  xs.sort((a, b) => a - b);
  total += xs.length;
  console.log(`${name.padEnd(24)} ${String(xs.length).padStart(9)} ${[0.5, 0.95, 0.99].map((p) => pct(xs, p).toFixed(1).padStart(6) + ' ms').join(' ')} ${xs.at(-1)!.toFixed(0).padStart(6)} ms`);
}
console.log(`\nThroughput: ${Math.round(total / seconds).toLocaleString()} requests/s`);
console.log('Status codes:', Object.fromEntries([...statuses].sort()));
