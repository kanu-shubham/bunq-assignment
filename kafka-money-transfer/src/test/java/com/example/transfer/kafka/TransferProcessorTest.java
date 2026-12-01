package com.example.transfer.kafka;

import com.example.transfer.ledger.InMemoryLedger;
import com.example.transfer.model.RejectionReason;
import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;
import com.example.transfer.model.TransferStatus;
import com.example.transfer.service.TransferService;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.MockConsumer;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;
import org.apache.kafka.clients.producer.MockProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.KafkaException;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringSerializer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class TransferProcessorTest {

    private static final TopicPartition TP = new TopicPartition(Topics.TRANSFER_REQUESTS, 0);

    private MockConsumer<String, TransferRequest> consumer;
    private MockProducer<String, TransferResult> producer;
    private InMemoryLedger ledger;
    private TransferProcessor processor;

    @BeforeEach
    void setUp() {
        consumer = new MockConsumer<>(OffsetResetStrategy.EARLIEST);
        producer = new MockProducer<>(true, new StringSerializer(), JsonSerde.serializer());
        ledger = new InMemoryLedger();
        ledger.open("alice", "EUR", 10_000);
        ledger.open("bob", "EUR", 5_000);
        processor = new TransferProcessor(consumer, producer, new TransferService(ledger));

        processor.start();
        consumer.rebalance(List.of(TP));
        consumer.updateBeginningOffsets(Map.of(TP, 0L));
    }

    private void enqueue(long offset, String id, String from, String to, long cents) {
        TransferRequest r = new TransferRequest(id, from, to, cents, "EUR", Instant.now());
        consumer.addRecord(new ConsumerRecord<>(Topics.TRANSFER_REQUESTS, 0, offset, from, r));
    }

    private long balance(String id) {
        return ledger.find(id).orElseThrow().balanceCents();
    }

    @Test
    void publishesResultsAndCommitsOffsetsInOneTransaction() {
        enqueue(0, "t1", "alice", "bob", 2_500);
        enqueue(1, "t2", "bob", "alice", 99_999);

        assertEquals(2, processor.pollOnce(Duration.ZERO));

        assertTrue(producer.transactionCommitted());
        List<ProducerRecord<String, TransferResult>> sent = producer.history();
        assertEquals(2, sent.size());
        assertEquals(Topics.TRANSFER_RESULTS, sent.get(0).topic());
        assertEquals("t1", sent.get(0).key());
        assertEquals(TransferStatus.COMPLETED, sent.get(0).value().status());
        assertEquals(RejectionReason.INSUFFICIENT_FUNDS, sent.get(1).value().reason());

        // offsets were committed through the producer transaction: next offset to read is 2
        Map<TopicPartition, ?> committed = producer.consumerGroupOffsetsHistory().get(0).values().iterator().next();
        assertEquals(2L, ((org.apache.kafka.clients.consumer.OffsetAndMetadata) committed.get(TP)).offset());

        assertEquals(7_500, balance("alice"));
        assertEquals(7_500, balance("bob"));
    }

    @Test
    void emptyPollDoesNotOpenTransaction() {
        assertEquals(0, processor.pollOnce(Duration.ZERO));
        assertFalse(producer.transactionInFlight());
        assertTrue(producer.history().isEmpty());
    }

    @Test
    void abortedTransactionIsReplayedWithoutMovingMoneyTwice() {
        enqueue(0, "t1", "alice", "bob", 1_000);
        producer.commitTransactionException = new KafkaException("broker unavailable");

        assertEquals(0, processor.pollOnce(Duration.ZERO));
        assertTrue(producer.transactionAborted());
        assertTrue(producer.history().isEmpty(), "aborted results must not be visible");

        assertEquals(0L, consumer.position(TP), "consumer must rewind to the last committed offset");

        // broker recovers; Kafka redelivers the record from the rewound position
        // (MockConsumer drops polled records, so we add it back to simulate that)
        producer.commitTransactionException = null;
        enqueue(0, "t1", "alice", "bob", 1_000);
        assertEquals(1, processor.pollOnce(Duration.ZERO));

        assertTrue(producer.transactionCommitted());
        assertEquals(1, producer.history().size());
        assertEquals(TransferStatus.COMPLETED, producer.history().get(0).value().status());
        assertEquals(9_000, balance("alice"), "money moved exactly once");
        assertEquals(6_000, balance("bob"));
    }

    @Test
    void redeliveredDuplicateEmitsSameResult() {
        enqueue(0, "t1", "alice", "bob", 1_000);
        enqueue(1, "t1", "alice", "bob", 1_000); // e.g. client retried the same command

        processor.pollOnce(Duration.ZERO);

        List<ProducerRecord<String, TransferResult>> sent = producer.history();
        assertEquals(2, sent.size());
        assertEquals(sent.get(0).value(), sent.get(1).value());
        assertEquals(9_000, balance("alice"));
    }
}
