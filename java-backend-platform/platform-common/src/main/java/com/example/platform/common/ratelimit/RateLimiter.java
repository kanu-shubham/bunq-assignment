package com.example.platform.common.ratelimit;

/**
 * TOKEN BUCKET: each client has a bucket of {@code capacity} tokens refilled at
 * {@code refillPerSecond}. A request takes a token; an empty bucket means HTTP 429.
 * Allows short bursts while enforcing an average rate.
 */
public interface RateLimiter {

    record Decision(boolean allowed, long remaining, long retryAfterMillis) {
    }

    Decision tryAcquire(String key);
}
