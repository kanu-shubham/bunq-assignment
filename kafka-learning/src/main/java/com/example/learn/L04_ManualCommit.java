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
 * LEVEL 4: Commit offsets yourself, AFTER the work is done (at-least-once).
 *
 * <p>GOAL: never lose a message, even if the program crashes.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>Auto-commit (Level 2) can commit an offset BEFORE you finished processing it.
 *       Crash then and that message is lost: "at most once".</li>
 *   <li>Here: enable.auto.commit=false, process the batch, then commitSync().
 *       Crash before the commit and the batch is read again: "at least once".</li>
 *   <li>At-least-once means duplicates can happen, so processing must be idempotent
 *       (safe to repeat). That is why the money-transfer project uses a transferId.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L04_ManualCommit
 *
 * <p>EXERCISE: add "if (r.value().contains("#3")) System.exit(1);" before the commit,
 * run, then remove it and run again. Messages #1 and #2 are processed twice. Why?
 *
 * <p>INTERVIEW: "commitSync or commitAsync?" commitAsync in the loop for speed,
 * commitSync on shutdown and on rebalance, where you must be sure it succeeded.
 */
public class L04_ManualCommit {

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(ConsumerConfig.GROUP_ID_CONFIG, "manual-commit-readers");
        props.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        props.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        props.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);   // we decide
        props.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, 10);        // small batches

        KafkaConsumer<String, String> consumer = new KafkaConsumer<>(props);
        Runtime.getRuntime().addShutdownHook(new Thread(consumer::wakeup));

        try {
            consumer.subscribe(List.of("hello"));
            while (true) {
                ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(500));
                for (ConsumerRecord<String, String> r : records) {
                    process(r);
                }
                if (!records.isEmpty()) {
                    consumer.commitSync();    // only now: "I am done with this batch"
                    System.out.println("Committed " + records.count() + " records");
                }
            }
        } catch (WakeupException e) {
            // shutdown
        } finally {
            consumer.close();
        }
    }

    private static void process(ConsumerRecord<String, String> r) {
        System.out.printf("Processing p%d@%d: %s%n", r.partition(), r.offset(), r.value());
    }
}
