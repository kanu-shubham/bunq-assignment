process.env.SERVICE_NAME ??= 'risk';
const { config, topics } = await import('../../lib/config.ts');
const { createKafka } = await import('../../lib/kafka.ts');
const { createRedis } = await import('../../lib/redis.ts');
const { logger } = await import('../../lib/logger.ts');
const { installShutdownHandlers, onShutdown } = await import('../../lib/shutdown.ts');
const { RiskService } = await import('./risk.ts');

const redis = createRedis();
onShutdown('redis', () => redis.quit());

const kafka = createKafka('risk');
const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
await producer.connect();
onShutdown('kafka producer', () => producer.disconnect());

const risk = new RiskService({ redis, producer, windowSec: config.velocityWindowSec, maxTransfers: config.velocityMaxTransfers });
// A different consumer group from the notifier: both receive EVERY event (fan-out).
const consumer = kafka.consumer({ groupId: 'risk' });
await consumer.connect();
await consumer.subscribe({ topic: topics.transfers, fromBeginning: true });
await consumer.run({
  partitionsConsumedConcurrently: 3,
  eachMessage: async ({ message }) => {
    const event = JSON.parse(message.value?.toString() ?? '{}');
    const { count, alerted } = await risk.handle(event);
    if (alerted) logger.warn({ account: event.data.fromAccount, count }, 'velocity alert raised');
  },
});
onShutdown('kafka consumer', () => consumer.disconnect());

installShutdownHandlers();
logger.info('risk service consuming');
