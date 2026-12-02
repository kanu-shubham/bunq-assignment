package com.example.platform.notifier;

import com.example.platform.common.events.Topics;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.config.KafkaListenerEndpointRegistry;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.MessageListenerContainer;
import org.springframework.kafka.test.utils.ContainerTestUtils;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Real Postgres (own notifier schema) and real Kafka. A fresh consumer group starting at
 * "latest" ignores events left in the topic by earlier runs.
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:postgresql://localhost:5432/platform_java_test?currentSchema=notifier",
        "spring.kafka.consumer.auto-offset-reset=latest",
        "spring.kafka.consumer.group-id=notifier-test-${random.uuid}"})
class NotifierIT {

    @Autowired Notifier notifier;
    @Autowired JdbcTemplate jdbc;
    @Autowired KafkaTemplate<String, String> kafka;
    @Autowired KafkaListenerEndpointRegistry registry;

    @BeforeEach
    void clean() {
        jdbc.execute("truncate processed_events, notifications restart identity");
        notifier.failureInjector = e -> { };
        for (MessageListenerContainer c : registry.getListenerContainers()) ContainerTestUtils.waitForAssignment(c, 6);
    }

    static String event(String eventId, String type) {
        return """
                {"eventId":"%s","type":"%s","occurredAt":"2026-01-01T10:00:00Z","data":{"transferId":"%s",
                 "fromAccount":"%s","toAccount":"%s","amountCents":1234,"currency":"EUR","status":"COMPLETED","reason":null}}"""
                .formatted(eventId, type, UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID());
    }

    long notifications() {
        return jdbc.queryForObject("select count(*) from notifications", Long.class);
    }

    @Test
    void duplicateEventIsAppliedOnce() {
        String e = event(UUID.randomUUID().toString(), "transfer.completed");
        assertThat(notifier.handle(e)).isEqualTo(Notifier.Outcome.PROCESSED);
        assertThat(notifier.handle(e)).isEqualTo(Notifier.Outcome.DUPLICATE);
        assertThat(notifications()).as("one sent + one received, not four").isEqualTo(2);
    }

    @Test
    void rejectedTransferNotifiesOnlyTheSender() {
        notifier.handle(event(UUID.randomUUID().toString(), "transfer.rejected"));
        assertThat(notifications()).isEqualTo(1);
    }

    @Test
    void poisonMessageIsRecognised() {
        assertThatThrownBy(() -> notifier.handle("not json")).isInstanceOf(PoisonMessageException.class);
        assertThatThrownBy(() -> notifier.handle("{\"type\":\"x\"}")).isInstanceOf(PoisonMessageException.class);
    }

    @Test
    void throughKafkaTemporaryFailureIsRetriedThenSucceeds() throws Exception {
        String id = UUID.randomUUID().toString();
        AtomicInteger attempts = new AtomicInteger();
        notifier.failureInjector = e -> {
            if (e.eventId().equals(id) && attempts.incrementAndGet() < 3) throw new IllegalStateException("db blip");
        };
        kafka.send(Topics.TRANSFERS, "k", event(id, "transfer.completed")).get();
        waitFor(() -> jdbc.queryForObject("select count(*) from processed_events where event_id = ?", Long.class, id) == 1);
        assertThat(attempts).hasValue(3);
    }

    @Test
    void throughKafkaPermanentFailureAndPoisonGoToTheDlq() throws Exception {
        String id = UUID.randomUUID().toString();
        notifier.failureInjector = e -> {
            if (e.eventId().equals(id)) throw new IllegalStateException("always broken");
        };
        String poison = "not json " + UUID.randomUUID();
        try (var dlq = new KafkaConsumer<String, String>(Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092",
                ConsumerConfig.GROUP_ID_CONFIG, "dlq-" + UUID.randomUUID(),
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "latest"), new StringDeserializer(), new StringDeserializer())) {
            dlq.subscribe(List.of(Topics.TRANSFERS_DLQ));
            while (dlq.assignment().isEmpty()) dlq.poll(Duration.ofMillis(200));

            kafka.send(Topics.TRANSFERS, "k", event(id, "transfer.completed")).get();
            kafka.send(Topics.TRANSFERS, "k", poison).get();

            List<ConsumerRecord<String, String>> got = new ArrayList<>();
            long end = System.currentTimeMillis() + 30_000;
            while (got.size() < 2 && System.currentTimeMillis() < end) {
                dlq.poll(Duration.ofMillis(500)).forEach(r -> {
                    if (r.value().contains(id) || r.value().equals(poison)) got.add(r);
                });
            }
            assertThat(got).hasSize(2);
            assertThat(got).anySatisfy(r -> assertThat(header(r, "kafka_dlt-exception-message")).contains("always broken"));
            assertThat(got).anySatisfy(r -> assertThat(header(r, "kafka_dlt-exception-message")).contains("unparseable"));
        }
        assertThat(notifications()).as("no partial side effects").isZero();
    }

    private static String header(ConsumerRecord<String, String> r, String name) {
        return new String(r.headers().lastHeader(name).value(), StandardCharsets.UTF_8);
    }

    private static void waitFor(java.util.function.BooleanSupplier condition) throws InterruptedException {
        long end = System.currentTimeMillis() + 20_000;
        while (!condition.getAsBoolean()) {
            if (System.currentTimeMillis() > end) throw new AssertionError("condition not met in time");
            Thread.sleep(100);
        }
    }
}
