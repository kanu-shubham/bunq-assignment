package com.example.platform.gateway;

import com.example.platform.common.ratelimit.MemoryTokenBucket;
import com.example.platform.common.ratelimit.RateLimiter;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;

import java.util.List;

/**
 * Distributed token bucket: the bucket lives in Redis, so ALL gateway instances share it.
 * The Lua script runs atomically inside Redis (no read-modify-write race between
 * instances) and uses Redis's own clock (TIME), so servers with skewed clocks agree.
 * If Redis is down we fall back to a local bucket: fail open, but still bounded.
 */
public class RedisRateLimiter implements RateLimiter {

    @SuppressWarnings("rawtypes")
    private static final DefaultRedisScript<List> TOKEN_BUCKET = new DefaultRedisScript<>("""
            local key = KEYS[1]
            local capacity = tonumber(ARGV[1])
            local refill = tonumber(ARGV[2])
            local t = redis.call('TIME')
            local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
            local data = redis.call('HMGET', key, 'tokens', 'ts')
            local tokens = tonumber(data[1])
            local ts = tonumber(data[2])
            if tokens == nil then tokens = capacity; ts = now end
            tokens = math.min(capacity, tokens + math.max(0, now - ts) * refill / 1000)
            local allowed = 0
            local retry = 0
            if tokens >= 1 then
              tokens = tokens - 1
              allowed = 1
            else
              retry = math.ceil((1 - tokens) * 1000 / refill)
            end
            redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', now)
            redis.call('PEXPIRE', key, math.ceil(capacity * 1000 / refill) + 1000)
            return {allowed, math.floor(tokens), retry}
            """, List.class);

    private final StringRedisTemplate redis;
    private final long capacity;
    private final double refillPerSecond;
    private final String prefix;
    private final MemoryTokenBucket fallback;

    public RedisRateLimiter(StringRedisTemplate redis, long capacity, double refillPerSecond, String prefix) {
        this.redis = redis;
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.prefix = prefix;
        this.fallback = new MemoryTokenBucket(capacity, refillPerSecond);
    }

    @Override
    public Decision tryAcquire(String key) {
        try {
            List<?> r = redis.execute(TOKEN_BUCKET, List.of(prefix + key), String.valueOf(capacity), String.valueOf(refillPerSecond));
            return new Decision(((Number) r.get(0)).longValue() == 1, ((Number) r.get(1)).longValue(), ((Number) r.get(2)).longValue());
        } catch (RuntimeException redisDown) {
            return fallback.tryAcquire(key);
        }
    }
}
