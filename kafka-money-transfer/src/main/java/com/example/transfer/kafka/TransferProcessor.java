package com.example.transfer.kafka;

import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;
import com.example.transfer.service.TransferService;
import org.apache.kafka.clients.consumer.Consumer;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.KafkaException;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.errors.AuthorizationException;
import org.apache.kafka.common.errors.OutOfOrderSequenceException;
import org.apache.kafka.common.errors.ProducerFencedException;
import org.apache.kafka.common.errors.WakeupException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Consumes {@link TransferRequest}s, runs them through {@link TransferService} and
 * publishes a {@link TransferResult} for each one.
 *
 * <p>Each polled batch is handled in one Kafka transaction: the result records and
 * the consumer offsets are committed together, or not at all. If the transaction
 * aborts, the consumer rewinds to the last committed offsets and the batch is
 * processed again; {@link TransferService} is idempotent, so the replay emits the
 * same results without moving money a second time.
 */
public class TransferProcessor implements Runnable, AutoCloseable {

    private static final Logger log = LoggerFactory.getLogger(TransferProcessor.class);

    private final Consumer<String, TransferRequest> consumer;
    private final Producer<String, TransferResult> producer;
    private final TransferService service;
    private final AtomicBoolean running = new AtomicBoolean(true);

    public TransferProcessor(Consumer<String, TransferRequest> consumer,
                             Producer<String, TransferResult> producer,
                             TransferService service) {
        this.consumer = consumer;
        this.producer = producer;
        this.service = service;
    }

    /** Must be called once before {@link #run()} or {@link #pollOnce(Duration)}. */
    public void start() {
        producer.initTransactions();
        consumer.subscribe(List.of(Topics.TRANSFER_REQUESTS));
    }

    @Override
    public void run() {
        try {
            while (running.get()) {
                pollOnce(Duration.ofMillis(500));
            }
        } catch (WakeupException e) {
            if (running.get()) {
                throw e;
            }
        } finally {
            close();
        }
    }

    /** Polls once and processes the batch transactionally. Returns the number of records handled. */
    public int pollOnce(Duration timeout) {
        ConsumerRecords<String, TransferRequest> records = consumer.poll(timeout);
        if (records.isEmpty()) {
            return 0;
        }
        producer.beginTransaction();
        try {
            Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
            for (ConsumerRecord<String, TransferRequest> record : records) {
                if (record.value() == null) {
                    log.warn("Skipping empty record at {}-{}@{}", record.topic(), record.partition(), record.offset());
                } else {
                    TransferResult result = service.process(record.value());
                    log.info("transfer {} -> {}{}", result.transferId(), result.status(),
                            result.reason() == null ? "" : " (" + result.reason() + ")");
                    producer.send(new ProducerRecord<>(Topics.TRANSFER_RESULTS, result.transferId(), result));
                }
                offsets.put(new TopicPartition(record.topic(), record.partition()),
                        new OffsetAndMetadata(record.offset() + 1));
            }
            producer.sendOffsetsToTransaction(offsets, consumer.groupMetadata());
            producer.commitTransaction();
            return records.count();
        } catch (ProducerFencedException | OutOfOrderSequenceException | AuthorizationException e) {
            // Fatal: another instance took over this transactional.id, or the producer is broken.
            log.error("Fatal producer error, stopping processor", e);
            running.set(false);
            throw e;
        } catch (KafkaException e) {
            log.warn("Aborting transaction, batch will be reprocessed", e);
            producer.abortTransaction();
            rewindToCommitted();
            return 0;
        }
    }

    private void rewindToCommitted() {
        Map<TopicPartition, OffsetAndMetadata> committed = consumer.committed(consumer.assignment());
        for (TopicPartition tp : consumer.assignment()) {
            OffsetAndMetadata om = committed.get(tp);
            if (om != null) {
                consumer.seek(tp, om.offset());
            } else {
                consumer.seekToBeginning(List.of(tp));
            }
        }
    }

    /** Stops the loop from another thread. */
    public void shutdown() {
        running.set(false);
        consumer.wakeup();
    }

    @Override
    public void close() {
        try {
            consumer.close();
        } finally {
            producer.close();
        }
    }
}
