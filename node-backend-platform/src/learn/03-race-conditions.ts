process.env.SERVICE_NAME ??= 'race-demo';
import { createPool, withTransaction } from '../lib/db.ts';

/**
 * RACE CONDITIONS: 100 concurrent requests each withdraw 1 from a balance of 50.
 * Correct answer: 50 succeed, balance ends at 0. Four implementations:
 *
 * Run (needs Postgres): node src/learn/03-race-conditions.ts
 */
const pool = createPool(undefined, 50);
await pool.query('create table if not exists demo_wallet (id int primary key, balance int not null, version int not null default 0)');

async function reset() {
  await pool.query('insert into demo_wallet (id, balance, version) values (1, 50, 0) on conflict (id) do update set balance = 50, version = 0');
}

async function run(label: string, withdraw: () => Promise<boolean>) {
  await reset();
  const results = await Promise.all(Array.from({ length: 100 }, withdraw));
  const balance = (await pool.query('select balance from demo_wallet where id = 1')).rows[0].balance;
  const ok = results.filter(Boolean).length;
  console.log(`${label.padEnd(36)} succeeded: ${String(ok).padStart(3)}   final balance: ${String(balance).padStart(3)}   ${ok === 50 && balance === 0 ? 'correct' : 'WRONG'}`);
}

// 1. Read, decide in JavaScript, write back. Two requests read 7, both write 6: a lost update.
await run('1. read-modify-write in app code', async () => {
  const { rows } = await pool.query('select balance from demo_wallet where id = 1');
  if (rows[0].balance <= 0) return false;
  await pool.query('update demo_wallet set balance = $1 where id = 1', [rows[0].balance - 1]);
  return true;
});

// 2. Let the database check and change in ONE statement. Simplest correct answer.
await run('2. atomic conditional UPDATE', async () => {
  const { rowCount } = await pool.query('update demo_wallet set balance = balance - 1 where id = 1 and balance > 0');
  return rowCount === 1;
});

// 3. Pessimistic locking: lock the row, others wait their turn. Needed when the
//    decision involves several rows or tables (like our ledger transfer).
await run('3. SELECT ... FOR UPDATE (pessimistic)', () => withTransaction(pool, async (tx) => {
  const { rows } = await tx.query('select balance from demo_wallet where id = 1 for update');
  if (rows[0].balance <= 0) return false;
  await tx.query('update demo_wallet set balance = balance - 1 where id = 1');
  return true;
}));

// 4. Optimistic locking: no lock; write only if nobody changed the row since we read it
//    (version check), otherwise retry. Great when conflicts are rare; here they are
//    constant, so it needs many retries.
await run('4. optimistic (version column + retry)', async () => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { rows } = await pool.query('select balance, version from demo_wallet where id = 1');
    if (rows[0].balance <= 0) return false;
    const { rowCount } = await pool.query(
      'update demo_wallet set balance = balance - 1, version = version + 1 where id = 1 and version = $1', [rows[0].version]);
    if (rowCount === 1) return true;
  }
  return false;
});

console.log(`
The same race exists without a database. Any "check, then await, then act" in Node
lets other requests run during the await. The gateway's load shedding had exactly
this bug until a test caught it (see src/services/gateway/app.ts).`);
await pool.query('drop table demo_wallet');
await pool.end();
