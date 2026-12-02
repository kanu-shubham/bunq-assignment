package com.example.platform.risk;

import com.example.platform.common.events.EventEnvelope;
import com.example.platform.common.events.TransferEvent;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/** Real Redis and Kafka; listeners off so the topic's backlog doesn't interfere. */
@SpringBootTest(properties = {"spring.kafka.listener.auto-startup=false", "risk.window-seconds=60", "risk.max-transfers=5"})
class RiskServiceIT {

    @Autowired RiskService risk;

    static EventEnvelope<TransferEvent> completed(String account, Instant at) {
        return new EventEnvelope<>(UUID.randomUUID().toString(), "transfer.completed", at.toString(),
                new TransferEvent(UUID.randomUUID().toString(), account, "x", 1, "EUR", "COMPLETED", null));
    }

    @Test
    void alertsOnceWhenAnAccountExceedsFivePerWindowAndReplaysChangeNothing() throws Exception {
        String account = UUID.randomUUID().toString();
        Instant t0 = Instant.now();
        List<EventEnvelope<TransferEvent>> events = new ArrayList<>();
        for (int i = 0; i < 8; i++) events.add(completed(account, t0.plusSeconds(i)));
        List<RiskService.Result> results = new ArrayList<>();
        for (var e : events) results.add(risk.handle(e));

        assertThat(results).extracting(RiskService.Result::count).containsExactly(1L, 2L, 3L, 4L, 5L, 6L, 7L, 8L);
        assertThat(results).extracting(RiskService.Result::alerted).containsExactly(false, false, false, false, false, true, false, false);
        assertThat(risk.handle(events.get(3)).count()).as("same eventId is not counted twice").isEqualTo(8);
    }

    @Test
    void transfersSpreadBeyondTheWindowDoNotAlert() throws Exception {
        String account = UUID.randomUUID().toString();
        boolean alerted = false;
        for (int i = 0; i < 10; i++) alerted |= risk.handle(completed(account, Instant.now().plusSeconds(i * 20L))).alerted();
        assertThat(alerted).isFalse();
    }

    @Test
    void rejectedTransfersAreIgnored() throws Exception {
        var e = new EventEnvelope<>(UUID.randomUUID().toString(), "transfer.rejected", Instant.now().toString(),
                new TransferEvent("t", "a", "b", 1, "EUR", "REJECTED", "INSUFFICIENT_FUNDS"));
        assertThat(risk.handle(e).count()).isZero();
    }
}
