package com.example.platform.common.ratelimit;

import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;

/**
 * In-process token bucket. Correct for ONE instance only: with N gateway instances each
 * allows the full rate. The gateway uses a Redis version shared by all instances and
 * falls back to this one when Redis is down.
 *
 * <p>{@code ConcurrentHashMap.compute} runs the update for one key atomically, so two
 * threads can't both take the last token.
 */
public class MemoryTokenBucket implements RateLimiter {

    private record Bucket(double tokens, long timestamp) {
    }

    private final ConcurrentHashMap<String, Bucket> buckets = new ConcurrentHashMap<>();
    private final long capacity;
    private final double refillPerSecond;
    private final LongSupplier clock;

    public MemoryTokenBucket(long capacity, double refillPerSecond, LongSupplier clock) {
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.clock = clock;
    }

    public MemoryTokenBucket(long capacity, double refillPerSecond) {
        this(capacity, refillPerSecond, System::currentTimeMillis);
    }

    @Override
    public Decision tryAcquire(String key) {
        long now = clock.getAsLong();
        Decision[] out = new Decision[1];
        buckets.compute(key, (k, b) -> {
            double tokens = b == null ? capacity : Math.min(capacity, b.tokens + (now - b.timestamp) * refillPerSecond / 1000);
            if (tokens >= 1) {
                out[0] = new Decision(true, (long) (tokens - 1), 0);
                return new Bucket(tokens - 1, now);
            }
            out[0] = new Decision(false, 0, (long) Math.ceil((1 - tokens) * 1000 / refillPerSecond));
            return new Bucket(tokens, now);
        });
        return out[0];
    }
}
