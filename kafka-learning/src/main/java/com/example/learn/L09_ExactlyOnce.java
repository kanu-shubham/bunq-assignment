package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.KafkaException;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.errors.ProducerFencedException;
import org.apache.kafka.common.serialization.ByteArrayDeserializer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;

/**
 * LEVEL 9: Exactly-once with Kafka transactions (consume, transform, produce).
 *
 * <p>GOAL: read from one topic and write to another so each input counts exactly once,
 * even if the program crashes at any moment.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>transactional.id on the producer, then initTransactions() once.</li>
 *   <li>For each batch: beginTransaction, send outputs, sendOffsetsToTransaction (the
 *       consumer's offsets become part of the transaction), commitTransaction.
 *       Outputs and "I have read this" become visible together, or not at all.</li>
 *   <li>Readers of the output must use isolation.level=read_committed, or they would also
 *       see outputs of aborted transactions.</li>
 *   <li>ProducerFencedException: a newer instance with the same transactional.id started.
 *       This one is a "zombie" and must stop.</li>
 *   <li>Transactions cover ONLY Kafka. A database write inside the loop is not undone by
 *       abortTransaction, so it still needs an idempotency key (see the money-transfer project).</li>
 * </ul>
 * Here: valid payments from "payments" are copied to "payments-validated", invalid ones dropped.
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L09_ExactlyOnce
 *
 * <p>EXERCISE: throw an exception after the 2nd send in a batch. Read payments-validated
 * with --isolation-level read_committed: nothing from that batch appears.
 *
 * <p>INTERVIEW: "Does Kafka support exactly-once?" Yes for read-process-write inside Kafka,
 * via idempotent producers plus transactions. Side effects outside Kafka need idempotency.
 */
public class L09_ExactlyOnce {

    public static void main(String[] args) {
        String bootstrap = L00_CreateTopics.BOOTSTRAP;

        Properties cp = new Properties();
        cp.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrap);
        cp.put(ConsumerConfig.GROUP_ID_CONFIG, "payment-validator");
        cp.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);
        cp.put(ConsumerConfig.ISOLATION_LEVEL_CONFIG, "read_committed");
        cp.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");

        Properties pp = new Properties();
        pp.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrap);
        pp.put(ProducerConfig.TRANSACTIONAL_ID_CONFIG, "payment-validator-1"); // implies idempotence + acks=all

        try (KafkaConsumer<String, byte[]> consumer = new KafkaConsumer<>(cp, new StringDeserializer(), new ByteArrayDeserializer());
             KafkaProducer<String, Payment> producer = new KafkaProducer<>(pp, new StringSerializer(), Json.serializer())) {

            producer.initTransactions();
            consumer.subscribe(List.of("payments"));
            long end = System.currentTimeMillis() + 10_000; // run 10 s for the demo

            while (System.currentTimeMillis() < end) {
                ConsumerRecords<String, byte[]> records = consumer.poll(Duration.ofMillis(500));
                if (records.isEmpty()) {
                    continue;
                }
                producer.beginTransaction();
                try {
                    Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
                    for (ConsumerRecord<String, byte[]> r : records) {
                        Payment pay = tryParse(r.value());
                        if (pay != null && pay.amountCents() > 0) {
                            producer.send(new ProducerRecord<>("payments-validated", r.key(), pay));
                        }
                        offsets.put(new TopicPartition(r.topic(), r.partition()), new OffsetAndMetadata(r.offset() + 1));
                    }
                    producer.sendOffsetsToTransaction(offsets, consumer.groupMetadata());
                    producer.commitTransaction();
                    System.out.println("Committed a transaction of " + records.count() + " input records");
                } catch (ProducerFencedException e) {
                    System.err.println("Fenced by a newer instance, stopping");
                    return;
                } catch (KafkaException e) {
                    producer.abortTransaction();
                    // rewind so the batch is read again
                    Map<TopicPartition, OffsetAndMetadata> committed = consumer.committed(consumer.assignment());
                    consumer.assignment().forEach(tp -> {
                        OffsetAndMetadata om = committed.get(tp);
                        if (om != null) {
                            consumer.seek(tp, om.offset());
                        } else {
                            consumer.seekToBeginning(List.of(tp));
                        }
                    });
                }
            }
        }
    }

    private static Payment tryParse(byte[] bytes) {
        try {
            return Json.deserializer(Payment.class).deserialize("payments", bytes);
        } catch (RuntimeException e) {
            return null;
        }
    }
}
