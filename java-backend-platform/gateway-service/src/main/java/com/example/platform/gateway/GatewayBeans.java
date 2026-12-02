package com.example.platform.gateway;

import com.example.platform.common.ratelimit.RateLimiter;
import com.example.platform.common.resilience.Bulkhead;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.core.StringRedisTemplate;

@Configuration
class GatewayBeans {

    @Bean
    RateLimiter rateLimiter(StringRedisTemplate redis, GatewayProperties p) {
        return new RedisRateLimiter(redis, p.rateLimitCapacity(), p.rateLimitRefillPerSec(), "rl:");
    }

    @Bean
    CacheAside cacheAside(StringRedisTemplate redis, GatewayProperties p) {
        return new CacheAside(redis, p.cacheTtlMs());
    }

    /** Load shedding: maxWait 0 means "no free slot? reject now". */
    @Bean
    Bulkhead admission(GatewayProperties p) {
        return new Bulkhead(p.maxInFlight(), 0);
    }
}
