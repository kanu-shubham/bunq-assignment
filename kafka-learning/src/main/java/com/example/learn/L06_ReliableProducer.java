package com.example.learn;

import org.apache.kafka.clients.producer.Callback;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.errors.RetriableException;
import org.apache.kafka.common.serialization.StringSerializer;

import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * LEVEL 6: A producer you can trust with money, and one that is fast.
 *
 * <p>GOAL: no lost messages, no duplicates from retries, and know when a send failed.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>acks=all: the broker answers only when every in-sync copy has the message.
 *       Combined with min.insync.replicas=2 on the topic, one broker can die safely.</li>
 *   <li>enable.idempotence=true: each message gets a sequence number, so the broker
 *       drops a retry it already stored. Retries can no longer create duplicates.</li>
 *   <li>delivery.timeout.ms: total time allowed for a send, retries included.</li>
 *   <li>linger.ms + batch.size + compression.type: wait a few ms to fill bigger batches
 *       and compress them. Much higher throughput for a tiny delay.</li>
 *   <li>A Callback runs when the broker answers: check the exception there! A send
 *       that fails without a callback (or .get()) fails silently.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L06_ReliableProducer
 * Then stop Kafka while it runs and watch the errors appear in the callback.
 *
 * <p>EXERCISE: send 100,000 messages with linger.ms=0, then with linger.ms=20 and
 * compression zstd. Time both.
 *
 * <p>INTERVIEW: "How do you guarantee a message is not lost?" acks=all, idempotence,
 * replication factor 3, min.insync.replicas=2, and handle send failures.
 */
public class L06_ReliableProducer {

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        // safety
        props.put(ProducerConfig.ACKS_CONFIG, "all");
        props.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        props.put(ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG, 120_000);
        // speed
        props.put(ProducerConfig.LINGER_MS_CONFIG, 10);
        props.put(ProducerConfig.BATCH_SIZE_CONFIG, 64 * 1024);
        props.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "zstd");

        AtomicInteger ok = new AtomicInteger();
        AtomicInteger failed = new AtomicInteger();

        Callback callback = (metadata, exception) -> {
            if (exception == null) {
                ok.incrementAndGet();
            } else if (exception instanceof RetriableException) {
                // the producer already retried until delivery.timeout.ms ran out
                failed.incrementAndGet();
                System.err.println("Gave up after retries: " + exception.getMessage());
            } else {
                // e.g. message too large, not authorized: retrying will not help
                failed.incrementAndGet();
                System.err.println("Permanent failure: " + exception);
            }
        };

        try (KafkaProducer<String, Payment> producer =
                     new KafkaProducer<>(props, new StringSerializer(), Json.serializer())) {
            for (int i = 0; i < 1_000; i++) {
                String from = "acct-" + (i % 20);
                Payment pay = new Payment(UUID.randomUUID().toString(), from, "acct-" + ((i + 1) % 20), 100 + i, "EUR");
                producer.send(new ProducerRecord<>("payments", from, pay), callback);
            }
        } // close() flushes and waits for all callbacks
        System.out.printf("Delivered %d, failed %d%n", ok.get(), failed.get());
    }
}
