package com.example.platform.relay;

import com.example.platform.relay.EventPublisher.OutboxEvent;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

/**
 * TRANSACTIONAL OUTBOX RELAY: moves events from the outbox table to Kafka.
 *
 * <p>Why not publish from the ledger directly? "Commit to Postgres, then send to Kafka"
 * breaks if the process dies in between: money moved, nobody told. The outbox row
 * commits WITH the money; this relay publishes it afterwards, retrying until acknowledged.
 *
 * <p>At-least-once: if we crash after Kafka acknowledged but before marking the rows,
 * they are sent again. Consumers deduplicate by eventId.
 *
 * <p>FOR UPDATE SKIP LOCKED: several relays can run for availability; each grabs a
 * different batch instead of waiting on rows another relay holds. (With several relays,
 * events for one key may go out of order; run one active relay when that matters.)
 */
@Component
public class OutboxRelay {

    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final EventPublisher publisher;
    private final int batchSize;
    private final AtomicLong published = new AtomicLong();

    public OutboxRelay(JdbcTemplate jdbc, PlatformTransactionManager txManager, EventPublisher publisher,
                       @Value("${relay.batch-size:200}") int batchSize) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.publisher = publisher;
        this.batchSize = batchSize;
    }

    public long published() {
        return published.get();
    }

    /** Publishes one batch; returns how many events went out. */
    public int publishBatch() {
        Integer n = tx.execute(status -> {
            List<OutboxEvent> events = jdbc.query("""
                    select id, topic, event_key, payload->>'eventId' as event_id, payload->>'type' as type, payload::text as payload
                    from outbox where published_at is null order by id limit ? for update skip locked""",
                    (rs, i) -> new OutboxEvent(rs.getLong("id"), rs.getString("topic"), rs.getString("event_key"),
                            rs.getString("event_id"), rs.getString("type"), rs.getString("payload")),
                    batchSize);
            if (events.isEmpty()) return 0;
            try {
                publisher.publish(events);
            } catch (Exception e) {
                throw new IllegalStateException("publish failed: " + e.getMessage(), e); // rolls back, rows unlocked
            }
            // Only after Kafka acknowledged every message:
            jdbc.update("update outbox set published_at = now() where id = any(?)",
                    (Object) events.stream().map(OutboxEvent::id).toArray(Long[]::new));
            return events.size();
        });
        int count = n == null ? 0 : n;
        published.addAndGet(count);
        return count;
    }

    public int batchSize() {
        return batchSize;
    }
}
