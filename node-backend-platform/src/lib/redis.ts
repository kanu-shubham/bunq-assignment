import { Redis } from 'ioredis';
import { config } from './config.ts';
import { logger } from './logger.ts';

export function createRedis(url = config.redisUrl): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 2,        // don't queue commands forever when Redis is down
    enableOfflineQueue: true,
    connectTimeout: 2_000,
  });
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis error'));
  return redis;
}
