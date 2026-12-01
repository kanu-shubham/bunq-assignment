package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.errors.WakeupException;
import org.apache.kafka.common.serialization.StringDeserializer;

import java.time.Duration;
import java.util.List;
import java.util.Properties;

/**
 * LEVEL 2: Your first consumer, with a clean shutdown.
 *
 * <p>GOAL: read messages in a loop and see their partition and offset.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>group.id names a consumer group. Consumers in the same group share partitions.
 *       Different groups each get every message.</li>
 *   <li>auto.offset.reset=earliest: a brand-new group starts from the first message.</li>
 *   <li>poll() returns a batch. Reading does NOT delete messages; Kafka only remembers
 *       the group's position (the committed offset).</li>
 *   <li>Here offsets are committed automatically every 5 seconds (the default).</li>
 *   <li>wakeup() is the only thread-safe consumer method. We call it from the shutdown
 *       hook to break out of poll().</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L02_HelloConsumer
 * Then run L01 in another terminal and watch messages arrive. Ctrl+C to stop.
 *
 * <p>EXERCISE: start the consumer twice (two terminals, same group). Each gets some
 * partitions. Then change the group id of one: now both get everything.
 *
 * <p>INTERVIEW: "What is the difference between a queue and Kafka?"
 * Reading does not remove the message, so many groups can read the same data, and replay it.
 */
public class L02_HelloConsumer {

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(ConsumerConfig.GROUP_ID_CONFIG, "hello-readers");
        props.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        props.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");

        KafkaConsumer<String, String> consumer = new KafkaConsumer<>(props);
        Thread mainThread = Thread.currentThread();

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            System.out.println("Stopping...");
            consumer.wakeup();             // makes poll() throw WakeupException
            try {
                mainThread.join();         // wait for the loop below to close the consumer
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }));

        try {
            consumer.subscribe(List.of("hello"));
            while (true) {
                ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(500));
                for (ConsumerRecord<String, String> r : records) {
                    System.out.printf("partition=%d offset=%d key=%s value=%s%n",
                            r.partition(), r.offset(), r.key(), r.value());
                }
            }
        } catch (WakeupException e) {
            // expected on shutdown
        } finally {
            consumer.close();              // commits offsets and leaves the group politely
            System.out.println("Consumer closed.");
        }
    }
}
