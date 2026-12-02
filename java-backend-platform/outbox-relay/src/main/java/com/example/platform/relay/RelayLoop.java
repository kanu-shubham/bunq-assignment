package com.example.platform.relay;

import com.example.platform.common.resilience.Retry;
import org.postgresql.PGConnection;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Runs the relay on its own thread for the life of the application.
 *
 * <p>LISTEN/NOTIFY: a dedicated connection LISTENs on "outbox"; the ledger's trigger
 * NOTIFYs on every insert, so getNotifications() returns within milliseconds and events
 * go out almost immediately. The poll interval is only a fallback.
 * SmartLifecycle gives a clean stop on shutdown: the current batch finishes first.
 */
@Component
@ConditionalOnProperty(name = "relay.loop-enabled", havingValue = "true", matchIfMissing = true) // tests drive the relay by hand
public class RelayLoop implements SmartLifecycle {

    private static final Logger log = LoggerFactory.getLogger(RelayLoop.class);

    private final OutboxRelay relay;
    private final DataSourceProperties db;
    private final int pollIntervalMs;
    private volatile boolean running; // volatile: written by the shutdown thread, read by the loop thread
    private Thread thread;

    public RelayLoop(OutboxRelay relay, DataSourceProperties db, @Value("${relay.poll-interval-ms:1000}") int pollIntervalMs) {
        this.relay = relay;
        this.db = db;
        this.pollIntervalMs = pollIntervalMs;
    }

    @Override
    public void start() {
        running = true;
        thread = Thread.ofPlatform().name("outbox-relay").start(this::loop);
        log.info("outbox relay started");
    }

    private void loop() {
        int failures = 0;
        while (running) {
            try (Connection listener = DriverManager.getConnection(db.getUrl(), db.getUsername(), db.getPassword())) {
                try (Statement st = listener.createStatement()) {
                    st.execute("LISTEN outbox");
                }
                PGConnection pg = listener.unwrap(PGConnection.class);
                while (running) {
                    int n = relay.publishBatch();
                    failures = 0;
                    if (n < relay.batchSize()) pg.getNotifications(pollIntervalMs); // sleep until NOTIFY or timeout
                }
            } catch (Exception e) {
                failures++;
                long delay = Retry.backoffDelay(failures, 200, 10_000, ThreadLocalRandom.current().nextDouble());
                log.error("outbox relay failed, retrying in {} ms: {}", delay, e.getMessage());
                try {
                    Thread.sleep(delay);
                } catch (InterruptedException ie) {
                    return;
                }
            }
        }
    }

    @Override
    public void stop() {
        running = false;
        try {
            if (thread != null) thread.join(pollIntervalMs + 5_000L);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        log.info("outbox relay stopped after publishing {} events", relay.published());
    }

    @Override
    public boolean isRunning() {
        return running;
    }
}
