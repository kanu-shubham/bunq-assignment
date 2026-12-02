package com.example.platform.relay;

import com.example.platform.relay.EventPublisher.OutboxEvent;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;

/** Uses its own schema with just an outbox table, so it doesn't depend on the ledger's migrations. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:postgresql://localhost:5432/platform_java_test?currentSchema=relay_test",
        "spring.datasource.hikari.maximum-pool-size=10",
        "relay.loop-enabled=false"})
class OutboxRelayIT {

    @Autowired JdbcTemplate jdbc;
    @Autowired PlatformTransactionManager txManager;
    @Autowired KafkaEventPublisher kafkaPublisher;

    @BeforeEach
    void schema() {
        jdbc.execute("create schema if not exists relay_test");
        jdbc.execute("""
                create table if not exists relay_test.outbox (id bigserial primary key, topic text not null, event_key text not null,
                  payload jsonb not null, created_at timestamptz not null default now(), published_at timestamptz)""");
        jdbc.execute("truncate relay_test.outbox restart identity");
    }

    /** Records batches; sleeps a little so concurrent relays really overlap. */
    static class FakePublisher implements EventPublisher {
        final List<OutboxEvent> sent = Collections.synchronizedList(new ArrayList<>());

        public void publish(List<OutboxEvent> events) throws Exception {
            Thread.sleep(3);
            sent.addAll(events);
        }
    }

    @Test
    void fourRelaysInParallelPublishEachEventExactlyOnce() throws Exception {
        jdbc.execute("""
                insert into relay_test.outbox (topic, event_key, payload)
                select 't', 'k' || g, jsonb_build_object('eventId', 'e' || g, 'type', 't') from generate_series(1, 1000) g""");
        FakePublisher fake = new FakePublisher();
        List<OutboxRelay> relays = new ArrayList<>();
        for (int i = 0; i < 4; i++) relays.add(new OutboxRelay(jdbc, txManager, fake, 50));
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (OutboxRelay r : relays) exec.submit(() -> { while (r.publishBatch() > 0) { } return null; });
        }
        assertThat(fake.sent).hasSize(1000);
        assertThat(fake.sent.stream().map(OutboxEvent::eventId).distinct().count()).as("no duplicates").isEqualTo(1000);
        assertThat(relays).allMatch(r -> r.published() > 0); // the work was shared
    }

    @Test
    void failedPublishLeavesRowsForTheNextAttempt() {
        jdbc.execute("insert into relay_test.outbox (topic, event_key, payload) values ('t', 'k', '{\"eventId\":\"e1\",\"type\":\"t\"}')");
        OutboxRelay broken = new OutboxRelay(jdbc, txManager, events -> { throw new IllegalStateException("kafka down"); }, 50);
        try {
            broken.publishBatch();
        } catch (IllegalStateException expected) {
            // rolled back
        }
        assertThat(jdbc.queryForObject("select count(*) from relay_test.outbox where published_at is null", Long.class)).isEqualTo(1L);
        FakePublisher fake = new FakePublisher();
        assertThat(new OutboxRelay(jdbc, txManager, fake, 50).publishBatch()).isEqualTo(1);
    }

    @Test
    void publishesToRealKafkaWithHeadersAndRepublishesAfterACrash() {
        String topic = "relay-test-" + UUID.randomUUID();
        String eventId = UUID.randomUUID().toString();
        jdbc.update("insert into relay_test.outbox (topic, event_key, payload) values (?, 'acct-1', ?::jsonb)",
                topic, "{\"eventId\":\"" + eventId + "\",\"type\":\"transfer.completed\"}");
        OutboxRelay relay = new OutboxRelay(jdbc, txManager, kafkaPublisher, 50);
        assertThat(relay.publishBatch()).isEqualTo(1);
        jdbc.execute("update relay_test.outbox set published_at = null"); // crash after ack, before marking
        assertThat(relay.publishBatch()).isEqualTo(1);

        try (var consumer = new KafkaConsumer<String, String>(Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092",
                ConsumerConfig.GROUP_ID_CONFIG, "t-" + UUID.randomUUID(),
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest"), new StringDeserializer(), new StringDeserializer())) {
            consumer.subscribe(List.of(topic));
            List<ConsumerRecord<String, String>> got = new ArrayList<>();
            long end = System.currentTimeMillis() + 20_000;
            while (got.size() < 2 && System.currentTimeMillis() < end) consumer.poll(Duration.ofMillis(500)).forEach(got::add);
            assertThat(got).hasSize(2).allSatisfy(r -> {
                assertThat(r.key()).isEqualTo("acct-1");
                assertThat(new String(r.headers().lastHeader("event-id").value(), StandardCharsets.UTF_8)).isEqualTo(eventId);
            });
        }
    }
}
