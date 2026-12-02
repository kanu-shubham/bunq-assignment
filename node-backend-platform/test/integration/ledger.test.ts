import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { setupDb, truncate } from './helpers.ts';
import { LedgerService } from '../../src/services/ledger/service.ts';

let pool: pg.Pool;
let ledger: LedgerService;

before(async () => { pool = await setupDb(); ledger = new LedgerService(pool); });
beforeEach(async () => truncate(pool));
after(async () => pool.end());

const eur = (owner: string, cents: number) => ledger.createAccount({ owner, currency: 'EUR', initialBalanceCents: cents });

test('300 concurrent random transfers: money is conserved, nothing goes negative, entries explain balances', async () => {
  const accounts = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((o) => eur(o, 10_000)));
  const ids = accounts.map((a) => a.id);
  let seed = 42;
  const rand = (n: number) => { seed = (seed * 16807) % 2147483647; return seed % n; };

  const results = await Promise.all(Array.from({ length: 300 }, () => {
    const from = ids[rand(5)]!;
    let to = ids[rand(5)]!;
    if (to === from) to = ids[(ids.indexOf(from) + 1) % 5]!;
    return ledger.transfer(randomUUID(), { fromAccount: from, toAccount: to, amountCents: 1 + rand(3000), currency: 'EUR' });
  }));

  const completed = results.filter((r) => r.transfer.status === 'COMPLETED').length;
  const rejected = results.filter((r) => r.transfer.status === 'REJECTED').length;
  assert.equal(completed + rejected, 300);
  assert.ok(completed > 100, `expected many completed, got ${completed}`);

  const { rows } = await pool.query<{ id: string; balance_cents: number; entries: number }>(
    `select a.id, a.balance_cents, coalesce(sum(e.amount_cents), 0)::bigint as entries
     from accounts a left join ledger_entries e on e.account_id = a.id group by a.id`);
  assert.equal(rows.reduce((s, r) => s + r.balance_cents, 0), 50_000, 'total money unchanged');
  for (const r of rows) {
    assert.ok(r.balance_cents >= 0);
    assert.equal(r.balance_cents, 10_000 + Number(r.entries), 'initial + entries = balance');
  }
  const counts = await pool.query('select (select count(*) from ledger_entries)::int as entries, (select count(*) from outbox)::int as outbox');
  assert.deepEqual(counts.rows[0], { entries: completed * 2, outbox: 300 });
});

test('20 concurrent requests with the same idempotency key move money exactly once', async () => {
  const [a, b] = await Promise.all([eur('a', 10_000), eur('b', 0)]);
  const input = { fromAccount: a.id, toAccount: b.id, amountCents: 1_000, currency: 'EUR' };
  const results = await Promise.all(Array.from({ length: 20 }, () => ledger.transfer('same-key-123', input)));

  assert.equal(new Set(results.map((r) => r.transfer.id)).size, 1, 'everyone gets the same transfer');
  assert.equal(results.filter((r) => !r.replayed).length, 1, 'exactly one request did the work');
  assert.equal((await ledger.getAccount(a.id)).balanceCents, 9_000);
  assert.equal((await pool.query('select count(*)::int as n from transfers')).rows[0].n, 1);
});

test('same key with a different body is rejected with 409', async () => {
  const [a, b] = await Promise.all([eur('a', 10_000), eur('b', 0)]);
  await ledger.transfer('key-abc-123', { fromAccount: a.id, toAccount: b.id, amountCents: 100, currency: 'EUR' });
  await assert.rejects(ledger.transfer('key-abc-123', { fromAccount: a.id, toAccount: b.id, amountCents: 999, currency: 'EUR' }),
    (err: { status?: number }) => err.status === 409);
});

test('opposite-direction transfers at the same time do not deadlock (ordered locking)', async () => {
  const [a, b] = await Promise.all([eur('a', 100_000), eur('b', 100_000)]);
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => ledger.transfer(randomUUID(),
    i % 2 ? { fromAccount: a.id, toAccount: b.id, amountCents: 10, currency: 'EUR' }
          : { fromAccount: b.id, toAccount: a.id, amountCents: 10, currency: 'EUR' })));
  assert.ok(results.every((r) => r.transfer.status === 'COMPLETED'));
  assert.equal((await ledger.getAccount(a.id)).balanceCents, 100_000);
});

test('rejections are stored and replayed, and change no balances', async () => {
  const [a, b, usd] = await Promise.all([eur('a', 500), eur('b', 0), ledger.createAccount({ owner: 'u', currency: 'USD', initialBalanceCents: 0 })]);
  const poor = await ledger.transfer('key-poor-1', { fromAccount: a.id, toAccount: b.id, amountCents: 501, currency: 'EUR' });
  assert.deepEqual([poor.transfer.status, poor.transfer.reason], ['REJECTED', 'INSUFFICIENT_FUNDS']);
  const fx = await ledger.transfer('key-fx-1', { fromAccount: a.id, toAccount: usd.id, amountCents: 1, currency: 'EUR' });
  assert.equal(fx.transfer.reason, 'CURRENCY_MISMATCH');
  const replay = await ledger.transfer('key-poor-1', { fromAccount: a.id, toAccount: b.id, amountCents: 501, currency: 'EUR' });
  assert.equal(replay.replayed, true);
  assert.equal((await ledger.getAccount(a.id)).balanceCents, 500);
});

test('unknown accounts give 404 and leave nothing behind', async () => {
  const a = await eur('a', 500);
  await assert.rejects(ledger.transfer('key-404-1', { fromAccount: a.id, toAccount: randomUUID(), amountCents: 1, currency: 'EUR' }),
    (err: { status?: number }) => err.status === 404);
  assert.equal((await pool.query('select count(*)::int as n from transfers')).rows[0].n, 0);
});

test('keyset pagination walks every entry once, newest first', async () => {
  const [a, b] = await Promise.all([eur('a', 100_000), eur('b', 0)]);
  for (let i = 0; i < 25; i++) await ledger.transfer(randomUUID(), { fromAccount: a.id, toAccount: b.id, amountCents: i + 1, currency: 'EUR' });
  const seen: number[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await ledger.listEntries(a.id, { limit: 10, cursor });
    seen.push(...page.items.map((e) => e.id));
    cursor = page.nextCursor ?? undefined;
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  assert.deepEqual(seen, [...seen].sort((x, y) => y - x));
});
