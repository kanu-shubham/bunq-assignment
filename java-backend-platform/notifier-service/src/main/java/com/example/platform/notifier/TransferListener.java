package com.example.platform.notifier;

import com.example.platform.common.events.Topics;
import io.micrometer.core.instrument.MeterRegistry;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

/**
 * concurrency = 3: three consumer threads, each owning some of the 6 partitions.
 * Messages within a partition are still processed strictly in order. Offsets are
 * committed by the container after the records are processed (never before).
 */
@Component
public class TransferListener {

    private final Notifier notifier;
    private final MeterRegistry metrics;

    public TransferListener(Notifier notifier, MeterRegistry metrics) {
        this.notifier = notifier;
        this.metrics = metrics;
    }

    @KafkaListener(topics = Topics.TRANSFERS, concurrency = "3")
    public void onTransfer(ConsumerRecord<String, String> record) {
        Notifier.Outcome outcome = notifier.handle(record.value());
        metrics.counter("events.processed", "consumer", "notifier", "outcome", outcome.name().toLowerCase()).increment();
    }
}
