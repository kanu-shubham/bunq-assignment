process.env.SERVICE_NAME ??= 'notifier';
const { topics } = await import('../../lib/config.ts');
const { createPool } = await import('../../lib/db.ts');
const { createKafka } = await import('../../lib/kafka.ts');
const { logger } = await import('../../lib/logger.ts');
const { installShutdownHandlers, onShutdown } = await import('../../lib/shutdown.ts');
const { Notifier } = await import('./notifier.ts');

const pool = createPool(undefined, 6);
onShutdown('postgres pool', () => pool.end());

const kafka = createKafka('notifier');
const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
await producer.connect();
onShutdown('kafka producer', () => producer.disconnect());

const notifier = new Notifier({ pool, dlqProducer: producer });
const consumer = kafka.consumer({ groupId: 'notifier' });
await consumer.connect();
await consumer.subscribe({ topic: topics.transfers, fromBeginning: true });
// Partitions are processed concurrently (up to 3 at a time); messages WITHIN a
// partition stay strictly in order. Offsets are committed after each message resolves.
await consumer.run({
  partitionsConsumedConcurrently: 3,
  eachMessage: async ({ topic, partition, message }) => {
    await notifier.handle({ topic, partition, offset: message.offset, key: message.key, value: message.value, headers: message.headers });
  },
});
onShutdown('kafka consumer', () => consumer.disconnect()); // finishes the current message, commits, leaves the group

installShutdownHandlers();
logger.info('notifier consuming');
