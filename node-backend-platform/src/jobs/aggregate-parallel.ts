import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { LineSplitter, parseLine } from './csv.ts';

/**
 * CPU-BOUND WORK WITH WORKER THREADS.
 *
 * Node runs your JavaScript on ONE thread. Parsing a million lines is pure CPU:
 * done on the main thread it blocks the event loop (a server would stop answering).
 * worker_threads run JavaScript in parallel on other cores.
 *
 * The file is cut into N byte ranges, each moved forward to the next newline so no
 * line is split between workers. Each worker aggregates its range; the main thread
 * merges the partial results (a tiny map-reduce).
 *
 * Usage: node src/jobs/aggregate-parallel.ts [file=data/transactions.csv] [workers=cores]
 */
type Partial = Array<[string, { count: number; total: number }]>;

async function aggregateRange(file: string, start: number, end: number): Promise<Partial> {
  const totals = new Map<string, { count: number; total: number }>();
  const lines = createReadStream(file, { start, end: end - 1, highWaterMark: 256 * 1024 }).pipe(new LineSplitter());
  for await (const line of lines as AsyncIterable<string>) {
    const row = parseLine(line);
    if (typeof row === 'string') continue; // header and broken rows
    const t = totals.get(row.accountId) ?? { count: 0, total: 0 };
    t.count++;
    t.total += Math.abs(row.amountCents);
    totals.set(row.accountId, t);
  }
  return [...totals];
}

/** Byte offsets that split the file into n parts, each starting at a line start. */
async function splitPoints(file: string, n: number): Promise<number[]> {
  const size = (await stat(file)).size;
  const fh = await open(file, 'r');
  const points = [0];
  const buf = Buffer.alloc(4096);
  for (let i = 1; i < n; i++) {
    let pos = Math.floor((size * i) / n);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) { pos = size; break; }
      const nl = buf.subarray(0, bytesRead).indexOf(10);
      if (nl >= 0) { pos += nl + 1; break; }
      pos += bytesRead;
    }
    points.push(pos);
  }
  points.push(size);
  await fh.close();
  return points;
}

export async function aggregate(file: string, workers: number) {
  const points = await splitPoints(file, workers);
  const partials = await Promise.all(points.slice(0, -1).map((start, i) => new Promise<Partial>((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { file, start, end: points[i + 1] } });
    w.once('message', resolve);
    w.once('error', reject);
  })));
  const merged = new Map<string, { count: number; total: number }>();
  for (const partial of partials) {
    for (const [account, t] of partial) {
      const m = merged.get(account) ?? { count: 0, total: 0 };
      m.count += t.count;
      m.total += t.total;
      merged.set(account, m);
    }
  }
  return merged;
}

if (!isMainThread) {
  const { file, start, end } = workerData as { file: string; start: number; end: number };
  parentPort!.postMessage(await aggregateRange(file, start, end));
} else if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] ?? 'data/transactions.csv';
  const max = Number(process.argv[3] ?? availableParallelism());
  for (const n of [...new Set([1, max])]) {
    const started = performance.now();
    const result = await aggregate(file, n);
    const ms = performance.now() - started;
    const rows = [...result.values()].reduce((s, t) => s + t.count, 0);
    console.log(`${n} worker(s): ${rows.toLocaleString()} rows, ${result.size.toLocaleString()} accounts in ${Math.round(ms)} ms`);
    if (n === max) {
      const top = [...result].sort((a, b) => b[1].count - a[1].count).slice(0, 3);
      console.log('Busiest accounts:', top.map(([a, t]) => `${a} (${t.count.toLocaleString()} tx)`).join(', '));
    }
  }
}
