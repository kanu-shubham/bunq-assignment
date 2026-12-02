process.env.SERVICE_NAME ??= 'pagination-bench';
import { createPool } from '../lib/db.ts';

/**
 * OFFSET vs KEYSET pagination on the imported table (run import-transactions first).
 * OFFSET n makes Postgres produce and discard n rows, so deep pages get slower and
 * slower. Keyset ("where id > last_seen") seeks straight to the page via the index.
 */
const pool = createPool(undefined, 1);
const n = (await pool.query<{ n: number }>('select count(*)::int as n from imported_transactions')).rows[0]!.n;
if (!n) throw new Error('imported_transactions is empty: run src/jobs/import-transactions.ts first');

async function time(sql: string, params: unknown[]): Promise<number> {
  await pool.query(sql, params); // warm up
  const runs = 5;
  const started = performance.now();
  for (let i = 0; i < runs; i++) await pool.query(sql, params);
  return (performance.now() - started) / runs;
}

console.log(`Table has ${n.toLocaleString()} rows. Fetching 50 rows at increasing depth:\n`);
console.log('depth      OFFSET      KEYSET');
for (const depth of [0, 10_000, 100_000, 500_000, Math.floor(n * 0.9)]) {
  const offsetMs = await time('select * from imported_transactions order by id limit 50 offset $1', [depth]);
  const { rows: [edge] } = await pool.query<{ id: number }>('select id from imported_transactions order by id limit 1 offset $1', [Math.max(0, depth - 1)]);
  const keysetMs = await time('select * from imported_transactions where id > $1 order by id limit 50', [depth === 0 ? 0 : edge!.id]);
  console.log(`${depth.toLocaleString().padEnd(10)} ${offsetMs.toFixed(2).padStart(7)} ms  ${keysetMs.toFixed(2).padStart(7)} ms`);
}
await pool.end();
