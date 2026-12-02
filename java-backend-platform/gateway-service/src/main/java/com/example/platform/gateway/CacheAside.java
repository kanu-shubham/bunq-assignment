package com.example.platform.gateway;

import com.example.platform.common.resilience.SingleFlight;
import org.springframework.data.redis.core.StringRedisTemplate;

import java.time.Duration;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;

/**
 * CACHE-ASIDE: read Redis; on a miss, load from the source and store it.
 * <ol>
 *   <li>TTL jitter (±10%): entries written together don't expire together.</li>
 *   <li>Singleflight: one load per key per instance on a miss (no stampede).</li>
 *   <li>The cache is an optimisation, never a hard dependency: Redis errors → load directly.</li>
 * </ol>
 * Trade-off to say out loud: cached data can be stale for up to the TTL. Never cache
 * what must be exact (a balance used to approve a payment).
 */
public class CacheAside {

    private final StringRedisTemplate redis;
    private final long ttlMs;
    private final SingleFlight<String> flight = new SingleFlight<>();
    final AtomicLong loads = new AtomicLong();

    public CacheAside(StringRedisTemplate redis, long ttlMs) {
        this.redis = redis;
        this.ttlMs = ttlMs;
    }

    public String get(String key, Supplier<String> loader) {
        try {
            String cached = redis.opsForValue().get(key);
            if (cached != null) return cached;
        } catch (RuntimeException redisDown) {
            return loader.get();
        }
        return flight.get(key, () -> {
            loads.incrementAndGet();
            String value = loader.get();
            long ttl = (long) (ttlMs * (0.9 + ThreadLocalRandom.current().nextDouble() * 0.2));
            try {
                redis.opsForValue().set(key, value, Duration.ofMillis(ttl));
            } catch (RuntimeException ignored) {
                // serving the value matters more than caching it
            }
            return value;
        });
    }

    public void invalidate(String key) {
        try {
            redis.delete(key);
        } catch (RuntimeException ignored) {
            // the entry expires on its own
        }
    }
}
