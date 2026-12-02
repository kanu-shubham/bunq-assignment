package com.example.platform.notifier;

import com.example.platform.common.events.EventEnvelope;
import com.example.platform.common.events.TransferEvent;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;
import java.util.function.Consumer;

/**
 * IDEMPOTENT CONSUMER: Kafka delivers at least once (and the outbox relay may publish
 * twice), so the same event can arrive more than once. The eventId is inserted into
 * processed_events IN THE SAME TRANSACTION as the notifications. If it is already
 * there, the event was handled: skip. Exactly-once effect on at-least-once delivery.
 */
@Service
public class Notifier {

    public enum Outcome { PROCESSED, DUPLICATE }

    private static final TypeReference<EventEnvelope<TransferEvent>> TYPE = new TypeReference<>() { };

    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    /** Test hook to simulate failures; does nothing in production. */
    volatile Consumer<EventEnvelope<TransferEvent>> failureInjector = e -> { };

    public Notifier(JdbcTemplate jdbc, PlatformTransactionManager txManager, ObjectMapper json) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.json = json;
    }

    public EventEnvelope<TransferEvent> parse(String value) {
        try {
            EventEnvelope<TransferEvent> event = json.readValue(value, TYPE);
            if (event.eventId() == null || event.data() == null || event.data().transferId() == null) {
                throw new IllegalArgumentException("missing eventId or data");
            }
            return event;
        } catch (Exception e) {
            throw new PoisonMessageException("unparseable event: " + e.getMessage(), e);
        }
    }

    public Outcome handle(String value) {
        EventEnvelope<TransferEvent> event = parse(value);
        failureInjector.accept(event);
        return tx.execute(status -> {
            int inserted = jdbc.update("insert into processed_events (event_id) values (?) on conflict do nothing", event.eventId());
            if (inserted == 0) return Outcome.DUPLICATE;
            TransferEvent d = event.data();
            String amount = String.format("%.2f %s", d.amountCents() / 100.0, d.currency());
            if (event.type().equals("transfer.completed")) {
                jdbc.update("insert into notifications (event_id, account_id, message) values (?, ?, ?), (?, ?, ?)",
                        event.eventId(), UUID.fromString(d.fromAccount()), "You sent " + amount,
                        event.eventId(), UUID.fromString(d.toAccount()), "You received " + amount);
            } else {
                jdbc.update("insert into notifications (event_id, account_id, message) values (?, ?, ?)",
                        event.eventId(), UUID.fromString(d.fromAccount()), "Your transfer of " + amount + " was declined (" + d.reason() + ")");
            }
            return Outcome.PROCESSED;
        });
    }
}
