package com.example.platform.relay;

import java.util.List;

/** Where outbox events go. Kafka in production; a fake in tests. Must throw if not acknowledged. */
public interface EventPublisher {

    record OutboxEvent(long id, String topic, String key, String eventId, String type, String payload) {
    }

    void publish(List<OutboxEvent> events) throws Exception;
}
