package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

import java.time.Duration;
import java.util.List;
import java.util.Properties;
import java.util.UUID;

/**
 * LEVEL 5: Send and receive Java objects as JSON.
 *
 * <p>GOAL: move real business objects (a Payment record) instead of plain text.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>Kafka stores bytes. A Serializer turns your object into bytes; a Deserializer
 *       turns bytes back into the object. See {@link Json}.</li>
 *   <li>You can pass serializer objects to the constructor instead of class names.</li>
 *   <li>JSON is easy to read but has no enforced contract. In production teams use
 *       Avro or Protobuf with a schema registry so producers cannot break consumers.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L05_JsonMessages
 *
 * <p>EXERCISE: add a field "description" to Payment. Do old messages still deserialize?
 * (They do: Jackson leaves the new field null. Removing or renaming fields is what breaks.)
 *
 * <p>INTERVIEW: "How do you change a message format without breaking consumers?"
 * Only make backward-compatible changes (add optional fields), enforced by a schema registry.
 */
public class L05_JsonMessages {

    public static void main(String[] args) {
        // --- produce 3 payments, keyed by the paying account ---
        Properties p = new Properties();
        p.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        try (KafkaProducer<String, Payment> producer =
                     new KafkaProducer<>(p, new StringSerializer(), Json.serializer())) {
            List<Payment> payments = List.of(
                    new Payment(UUID.randomUUID().toString(), "alice", "bob", 2_500, "EUR"),
                    new Payment(UUID.randomUUID().toString(), "bob", "carol", 1_000, "EUR"),
                    new Payment(UUID.randomUUID().toString(), "alice", "carol", 700, "EUR"));
            for (Payment payment : payments) {
                producer.send(new ProducerRecord<>("payments", payment.fromAccount(), payment));
                System.out.println("Sent " + payment);
            }
        }

        // --- read them back with a brand-new group (so we start from the beginning) ---
        Properties c = new Properties();
        c.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        c.put(ConsumerConfig.GROUP_ID_CONFIG, "json-demo-" + UUID.randomUUID());
        c.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        try (KafkaConsumer<String, Payment> consumer =
                     new KafkaConsumer<>(c, new StringDeserializer(), Json.deserializer(Payment.class))) {
            consumer.subscribe(List.of("payments"));
            long end = System.currentTimeMillis() + 5_000;
            while (System.currentTimeMillis() < end) {
                for (ConsumerRecord<String, Payment> r : consumer.poll(Duration.ofMillis(500))) {
                    Payment pay = r.value(); // already a Java object
                    System.out.printf("Got %s pays %s %.2f %s%n",
                            pay.fromAccount(), pay.toAccount(), pay.amountCents() / 100.0, pay.currency());
                }
            }
        }
    }
}
