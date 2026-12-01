package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.ByteArrayDeserializer;
import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Properties;
import java.util.UUID;

/**
 * LEVEL 7: Poison pills and the dead-letter topic (DLT).
 *
 * <p>GOAL: one broken message must not stop everything behind it.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>If a consumer deserializes with a JSON deserializer and one message is broken,
 *       poll() throws every time: the partition is stuck forever. This is a "poison pill".</li>
 *   <li>Fix: read raw bytes (ByteArrayDeserializer), parse yourself, and send anything
 *       you cannot handle to a separate topic, the DLT, with the reason in headers.</li>
 *   <li>Headers are key/value metadata on a message, separate from the value.</li>
 *   <li>Someone (or a tool) later inspects the DLT, fixes the cause and replays.</li>
 * </ul>
 * The logic lives in {@link PaymentHandler}; see PaymentHandlerTest.
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L07_DeadLetterTopic
 *
 * <p>EXERCISE: add a retry topic before the DLT: failures go to "payments.retry" first,
 * and only after 3 attempts (count them in a header) to the DLT.
 *
 * <p>INTERVIEW: "A consumer keeps crashing on one message. What do you do?"
 * Catch it, send it to a DLT with context, alert, continue. Never block the partition.
 */
public class L07_DeadLetterTopic {

    public static void main(String[] args) {
        String bootstrap = L00_CreateTopics.BOOTSTRAP;

        // 1. write two good payments and two poison pills straight as bytes
        Properties pp = new Properties();
        pp.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrap);
        try (KafkaProducer<String, byte[]> raw = new KafkaProducer<>(pp, new StringSerializer(), new ByteArraySerializer())) {
            List<String> messages = List.of(
                    "{\"paymentId\":\"g1\",\"fromAccount\":\"alice\",\"toAccount\":\"bob\",\"amountCents\":500,\"currency\":\"EUR\"}",
                    "this is not json",
                    "{\"paymentId\":\"b2\",\"fromAccount\":\"alice\",\"toAccount\":\"bob\",\"amountCents\":-9,\"currency\":\"EUR\"}",
                    "{\"paymentId\":\"g2\",\"fromAccount\":\"bob\",\"toAccount\":\"carol\",\"amountCents\":300,\"currency\":\"EUR\"}");
            for (String m : messages) {
                raw.send(new ProducerRecord<>("payments", "alice", m.getBytes(StandardCharsets.UTF_8)));
            }
        }

        // 2. consume raw bytes; the handler decides: process, or dead-letter
        Properties cp = new Properties();
        cp.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrap);
        cp.put(ConsumerConfig.GROUP_ID_CONFIG, "dlt-demo-" + UUID.randomUUID());
        cp.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        try (KafkaConsumer<String, byte[]> consumer = new KafkaConsumer<>(cp, new StringDeserializer(), new ByteArrayDeserializer());
             KafkaProducer<String, byte[]> dlt = new KafkaProducer<>(pp, new StringSerializer(), new ByteArraySerializer())) {
            PaymentHandler handler = new PaymentHandler(dlt, pay -> System.out.println("Processed " + pay));
            consumer.subscribe(List.of("payments"));
            long end = System.currentTimeMillis() + 6_000;
            while (System.currentTimeMillis() < end) {
                for (ConsumerRecord<String, byte[]> r : consumer.poll(Duration.ofMillis(500))) {
                    handler.handle(r);
                }
            }
        }
        System.out.println("Bad messages are in payments.DLT. Inspect with:");
        System.out.println("kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic payments.DLT "
                + "--from-beginning --property print.headers=true");
    }
}
