process.env.SERVICE_NAME ??= 'outbox-relay';
const { createPool } = await import('../../lib/db.ts');
const { createKafka } = await import('../../lib/kafka.ts');
const { logger } = await import('../../lib/logger.ts');
const { installShutdownHandlers, onShutdown } = await import('../../lib/shutdown.ts');
const { OutboxRelay } = await import('./relay.ts');

const pool = createPool(undefined, 4);
onShutdown('postgres pool', () => pool.end());

const producer = createKafka('outbox-relay').producer({ idempotent: true, maxInFlightRequests: 1 });
await producer.connect();
onShutdown('kafka producer', () => producer.disconnect());

const relay = new OutboxRelay({ pool, producer });
await relay.start();
onShutdown('relay loop', () => relay.stop());

installShutdownHandlers();
logger.info('outbox relay running');
