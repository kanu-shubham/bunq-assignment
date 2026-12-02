import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Producer } from 'kafkajs';
import type pg from 'pg';
import { fakeProducer, setupDb, truncate } from './helpers.ts';
import { topics } from '../../src/lib/config.ts';
import { createKafka } from '../../src/lib/kafka.ts';
import { LedgerService } from '../../src/services/ledger/service.ts';
import { OutboxRelay } from '../../src/services/outbox-relay/relay.ts';
import { Notifier, type IncomingMessage } from '../../src/services/notifier/notifier.ts';
import { createTopics } from '../../src/scripts/create-topics.ts';

let pool: pg.Pool;
let ledger: LedgerService;

before(async () => { pool = await setupDb(); ledger = new LedgerService(pool); await createTopics(); });
beforeEach(async () => truncate(pool));
after(async () => pool.end());

async function makeTransfer(): Promise<string> {
  const [a, b] = await Promise.all([
    ledger.createAccount({ owner: 'a', currency: 'EUR', initialBalanceCents: 10_000 }),
    ledger.createAccount({ owner: 'b', currency: 'EUR', initialBalanceCents: 0 })]);
  return (await ledger.transfer(randomUUID(), { fromAccount: a.id, toAccount: b.id, amountCents: 1234, currency: 'EUR' })).transfer.id;
}

async function outboxMessage(): Promise<IncomingMessage> {
  const { rows } = await pool.query<{ key: string; payload: unknown }>('select key, payload from outbox order by id desc limit 1');
  return { topic: topics.transfers, partition: 0, offset: '0', key: Buffer.from(rows[0]!.key), value: Buffer.from(JSON.stringify(rows[0]!.payload)) };
}

const notificationCount = async () => (await pool.query('select count(*)::int as n from notifications')).rows[0].n as number;

test('outbox → real Kafka → notifier, with a duplicate publish applied only once', async () => {
  const transferId = await makeTransfer();
  const kafka = createKafka('test');
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();
  const relay = new OutboxRelay({ pool, producer });

  assert.equal(await relay.publishBatch(), 1);
  // Simulate the relay crashing after Kafka confirmed but before marking the row:
  await pool.query('update outbox set published_at = null');
  assert.equal(await relay.publishBatch(), 1, 'published a second time');
  assert.equal(await relay.publishBatch(), 0);

  const consumer = kafka.consumer({ groupId: `test-${randomUUID()}` });
  await consumer.connect();
  await consumer.subscribe({ topic: topics.transfers, fromBeginning: true });
  const notifier = new Notifier({ pool, dlqProducer: producer });
  const outcomes: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('did not receive both copies')), 20_000);
    consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        if (!message.value?.toString().includes(transferId)) return; // other tests' events
        assert.equal(message.headers?.['event-type']?.toString(), 'transfer.completed');
        outcomes.push(await notifier.handle({ topic, partition, offset: message.offset, key: message.key, value: message.value, headers: message.headers }));
        if (outcomes.length === 2) { clearTimeout(timer); resolve(); }
      },
    }).catch(reject);
  });
  await consumer.disconnect();
  await producer.disconnect();

  assert.deepEqual(outcomes, ['processed', 'duplicate']);
  assert.equal(await notificationCount(), 2, 'one "sent" and one "received", not four');
});

test('four relays in parallel publish 1,000 events exactly once (FOR UPDATE SKIP LOCKED)', async () => {
  await pool.query(`insert into outbox (topic, key, payload)
    select 'test', 'k' || g, jsonb_build_object('eventId', 'e' || g, 'type', 't') from generate_series(1, 1000) g`);
  const producer = fakeProducer(3);
  const relays = Array.from({ length: 4 }, () => new OutboxRelay({ pool, producer: producer as unknown as Producer, batchSize: 50 }));
  const drain = async (relay: OutboxRelay) => { while ((await relay.publishBatch()) > 0) { /* keep going */ } };
  await Promise.all(relays.map(drain));

  const ids = producer.sent.flatMap((b) => b.messages.map((m) => m.headers!['event-id']));
  assert.equal(ids.length, 1000);
  assert.equal(new Set(ids).size, 1000, 'no event published twice');
  assert.ok(relays.every((r) => r.published > 0), 'work was shared between relays');
});

test('notifier retries a temporary failure and then succeeds', async () => {
  await makeTransfer();
  const notifier = new Notifier({ pool, dlqProducer: fakeProducer() as unknown as Producer, maxAttempts: 3 });
  const attempts: number[] = [];
  notifier.failureInjector = (_e, attempt) => { attempts.push(attempt); if (attempt < 3) throw new Error('db blip'); };
  assert.equal(await notifier.handle(await outboxMessage()), 'processed');
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(await notificationCount(), 2);
});

test('notifier sends permanently failing and unparseable messages to the DLQ and moves on', async () => {
  await makeTransfer();
  const dlq = fakeProducer();
  const notifier = new Notifier({ pool, dlqProducer: dlq as unknown as Producer, maxAttempts: 2 });
  notifier.failureInjector = () => { throw new Error('always broken'); };
  assert.equal(await notifier.handle(await outboxMessage()), 'dead_lettered');

  notifier.failureInjector = undefined;
  assert.equal(await notifier.handle({ topic: topics.transfers, partition: 2, offset: '77', key: null, value: Buffer.from('not json') }), 'dead_lettered');

  assert.equal(dlq.sent.length, 2);
  assert.equal(dlq.sent[0]!.topic, topics.transfersDlq);
  assert.match(String(dlq.sent[0]!.messages[0]!.headers!['dlq-reason']), /failed after 2 attempts: always broken/);
  assert.equal(dlq.sent[1]!.messages[0]!.headers!['dlq-source'], 'ledger.transfers-2@77');
  assert.equal(await notificationCount(), 0, 'failed handling left no partial side effects');
});
