package com.example.platform.risk;

import com.example.platform.common.events.EventEnvelope;
import com.example.platform.common.events.Topics;
import com.example.platform.common.events.TransferEvent;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Service;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * REAL-TIME VELOCITY CHECK: flag an account making more than N transfers in a sliding
 * window (e.g. 5 per 60 s), a common first fraud rule.
 *
 * <p>State lives in Redis so every risk instance shares it. One sorted set per account:
 * member = eventId, score = event time. The Lua script adds, trims and counts in one
 * atomic step (no race between instances). Using eventId as the member makes replays
 * harmless. SET NX limits alerts to one per account per window.
 */
@Service
public class RiskService {

    private static final DefaultRedisScript<Long> SLIDING_WINDOW = new DefaultRedisScript<>("""
            local key = KEYS[1]
            local now = tonumber(ARGV[1])
            local window = tonumber(ARGV[2])
            redis.call('ZADD', key, now, ARGV[3])
            redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
            redis.call('PEXPIRE', key, window)
            return redis.call('ZCARD', key)
            """, Long.class);

    public record Result(long count, boolean alerted) {
    }

    private final StringRedisTemplate redis;
    private final KafkaTemplate<String, String> kafka;
    private final ObjectMapper json;
    private final long windowMs;
    private final int maxTransfers;

    public RiskService(StringRedisTemplate redis, KafkaTemplate<String, String> kafka, ObjectMapper json,
                       @Value("${risk.window-seconds:60}") long windowSeconds, @Value("${risk.max-transfers:5}") int maxTransfers) {
        this.redis = redis;
        this.kafka = kafka;
        this.json = json;
        this.windowMs = windowSeconds * 1000;
        this.maxTransfers = maxTransfers;
    }

    public Result handle(EventEnvelope<TransferEvent> event) throws Exception {
        if (!"transfer.completed".equals(event.type())) return new Result(0, false);
        String account = event.data().fromAccount();
        long eventTime = Instant.parse(event.occurredAt()).toEpochMilli(); // event time: replays give the same answer
        Long count = redis.execute(SLIDING_WINDOW, List.of("velocity:" + account),
                String.valueOf(eventTime), String.valueOf(windowMs), event.eventId());
        long c = count == null ? 0 : count;
        if (c <= maxTransfers) return new Result(c, false);

        Boolean first = redis.opsForValue().setIfAbsent("risk:alerted:" + account, "1", Duration.ofMillis(windowMs));
        if (!Boolean.TRUE.equals(first)) return new Result(c, false);
        kafka.send(Topics.RISK_ALERTS, account, toJson(new EventEnvelope<>(UUID.randomUUID().toString(),
                "risk.velocity_exceeded", Instant.now().toString(),
                Map.of("account", account, "count", c, "windowSec", windowMs / 1000, "triggeredBy", event.data().transferId()))))
                .get();
        return new Result(c, true);
    }

    private String toJson(Object o) throws JsonProcessingException {
        return json.writeValueAsString(o);
    }
}
