package com.example.platform.relay;

import org.apache.kafka.clients.producer.ProducerRecord;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Sends a whole batch asynchronously (the producer pipelines and batches them), then
 * waits until Kafka has acknowledged EVERY message before returning.
 */
@Component
public class KafkaEventPublisher implements EventPublisher {

    private final KafkaTemplate<String, String> kafka;

    public KafkaEventPublisher(KafkaTemplate<String, String> kafka) {
        this.kafka = kafka;
    }

    @Override
    public void publish(List<OutboxEvent> events) throws Exception {
        CompletableFuture<?>[] acks = events.stream().map(e -> {
            ProducerRecord<String, String> record = new ProducerRecord<>(e.topic(), e.key(), e.payload());
            record.headers().add("event-id", e.eventId().getBytes(StandardCharsets.UTF_8));
            record.headers().add("event-type", e.type().getBytes(StandardCharsets.UTF_8));
            return kafka.send(record);
        }).toArray(CompletableFuture[]::new);
        CompletableFuture.allOf(acks).get(30, TimeUnit.SECONDS);
    }
}
