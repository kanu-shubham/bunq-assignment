import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPool } from '../lib/db.ts';

/**
 * Applies migrations/*.sql in name order, each exactly once, each in its own transaction.
 * pg_advisory_lock makes concurrent runs (several instances starting together during a
 * deploy) wait for each other instead of applying the same migration twice.
 */
const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url).pathname;
const LOCK_ID = 727274; // any constant shared by all instances

export async function migrate(databaseUrl?: string): Promise<string[]> {
  const pool = createPool(databaseUrl, 2);
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_ID]);
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
    await pool.end();
  }
  return applied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const applied = await migrate();
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
}
