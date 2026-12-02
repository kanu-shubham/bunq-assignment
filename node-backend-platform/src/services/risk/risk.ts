import type { Producer } from 'kafkajs';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { topics } from '../../lib/config.ts';
import type { EventEnvelope } from '../../lib/kafka.ts';
import type { TransferEvent } from '../ledger/service.ts';

/**
 * REAL-TIME VELOCITY CHECK: flag an account making more than N transfers within a
 * sliding window (e.g. 5 per 60 s), a common first fraud rule.
 *
 * State lives in Redis, shared by every risk instance: one sorted set per account,
 * member = eventId, score = event time. A Lua script adds, trims and counts in one
 * atomic step. Using eventId as the member makes replays harmless: re-adding the same
 * member does not increase the count. SET NX limits alerts to one per account per window.
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZADD', key, now, ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
redis.call('PEXPIRE', key, window)
return redis.call('ZCARD', key)
`;

type RedisWithWindow = Redis & { slidingWindow(key: string, now: number, windowMs: number, member: string): Promise<number> };

export class RiskService {
  private readonly redis: RedisWithWindow;
  private readonly producer: Producer;
  private readonly windowMs: number;
  private readonly maxTransfers: number;

  constructor(opts: { redis: Redis; producer: Producer; windowSec: number; maxTransfers: number }) {
    if (!('slidingWindow' in opts.redis)) opts.redis.defineCommand('slidingWindow', { numberOfKeys: 1, lua: SLIDING_WINDOW_LUA });
    this.redis = opts.redis as RedisWithWindow;
    this.producer = opts.producer;
    this.windowMs = opts.windowSec * 1000;
    this.maxTransfers = opts.maxTransfers;
  }

  async handle(event: EventEnvelope<TransferEvent>): Promise<{ count: number; alerted: boolean }> {
    if (event.type !== 'transfer.completed') return { count: 0, alerted: false };
    const account = event.data.fromAccount;
    // Event time, not "now": replaying old events gives the same answer.
    const eventTime = Date.parse(event.occurredAt);
    const count = await this.redis.slidingWindow(`velocity:${account}`, eventTime, this.windowMs, event.eventId);
    if (count <= this.maxTransfers) return { count, alerted: false };

    const first = await this.redis.set(`risk:alerted:${account}`, '1', 'PX', this.windowMs, 'NX');
    if (first !== 'OK') return { count, alerted: false };
    await this.producer.send({
      topic: topics.riskAlerts,
      messages: [{
        key: account,
        value: JSON.stringify({
          eventId: randomUUID(),
          type: 'risk.velocity_exceeded',
          occurredAt: new Date().toISOString(),
          data: { account, count, windowSec: this.windowMs / 1000, triggeredBy: event.data.transferId },
        }),
      }],
    });
    return { count, alerted: true };
  }
}
