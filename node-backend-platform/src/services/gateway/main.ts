process.env.SERVICE_NAME ??= 'gateway';
const { config } = await import('../../lib/config.ts');
const { CacheAside } = await import('../../lib/cache.ts');
const { ServiceClient } = await import('../../lib/http/client.ts');
const { buildServer } = await import('../../lib/http/server.ts');
const { logger } = await import('../../lib/logger.ts');
const { RedisTokenBucket } = await import('../../lib/rateLimit.ts');
const { createRedis } = await import('../../lib/redis.ts');
const { installShutdownHandlers, onShutdown } = await import('../../lib/shutdown.ts');
const { registerGatewayRoutes } = await import('./app.ts');

const redis = createRedis();
onShutdown('redis', () => redis.quit());

const ledger = new ServiceClient({ name: 'ledger', baseUrl: config.ledgerUrl, timeoutMs: 800 });
const app = buildServer({
  defaultBudgetMs: config.requestBudgetMs,
  readiness: async () => { await redis.ping(); },
});
registerGatewayRoutes(app, {
  ledger,
  rateLimiter: new RedisTokenBucket(redis, { capacity: config.rateLimitCapacity, refillPerSec: config.rateLimitRefillPerSec }),
  cache: new CacheAside(redis, { ttlSec: 2 }),
  maxInFlight: config.maxInFlight,
});
onShutdown('http server', () => app.close());

installShutdownHandlers();
await app.listen({ port: config.gatewayPort, host: '0.0.0.0' });
logger.info({ port: config.gatewayPort }, 'gateway listening');
