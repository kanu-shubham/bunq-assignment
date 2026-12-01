package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRebalanceListener;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.CooperativeStickyAssignor;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.errors.WakeupException;
import org.apache.kafka.common.serialization.StringDeserializer;

import java.time.Duration;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;

/**
 * LEVEL 8: Survive rebalances and restarts like a production consumer.
 *
 * <p>GOAL: when partitions move between consumers, nothing is lost and little is repeated.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>A REBALANCE happens when a consumer joins, leaves, or is too slow (it did not call
 *       poll() within max.poll.interval.ms). Partitions are reassigned.</li>
 *   <li>ConsumerRebalanceListener.onPartitionsRevoked: your last chance to commit what you
 *       processed before another consumer takes the partition over.</li>
 *   <li>We commit exact offsets per partition (offset + 1 = the NEXT one to read).</li>
 *   <li>commitAsync in the loop (fast), commitSync on revoke and shutdown (certain).</li>
 *   <li>CooperativeStickyAssignor: only the partitions that move are paused, not all.</li>
 *   <li>group.instance.id (static membership): a quick restart keeps its partitions
 *       without a rebalance, as long as it is back within session.timeout.ms.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L08_RebalanceAware
 * Start a second copy with KAFKA_INSTANCE=b and watch partitions being revoked and assigned.
 *
 * <p>EXERCISE: add Thread.sleep(400_000) in process() and watch the consumer get kicked out
 * (max.poll.interval.ms defaults to 5 minutes).
 *
 * <p>INTERVIEW: "What causes a rebalance storm and how do you avoid it?" Slow processing
 * and restarts. Keep batches short, use static membership and the cooperative assignor.
 */
public class L08_RebalanceAware {

    public static void main(String[] args) {
        String instance = System.getenv().getOrDefault("KAFKA_INSTANCE", "a");

        Properties props = new Properties();
        props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(ConsumerConfig.GROUP_ID_CONFIG, "payment-auditors");
        props.put(ConsumerConfig.GROUP_INSTANCE_ID_CONFIG, "auditor-" + instance);
        props.put(ConsumerConfig.PARTITION_ASSIGNMENT_STRATEGY_CONFIG, CooperativeStickyAssignor.class.getName());
        props.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);
        props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");

        KafkaConsumer<String, String> consumer =
                new KafkaConsumer<>(props, new StringDeserializer(), new StringDeserializer());
        Map<TopicPartition, OffsetAndMetadata> processed = new HashMap<>();
        Thread main = Thread.currentThread();

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            consumer.wakeup();
            try {
                main.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }));

        ConsumerRebalanceListener listener = new ConsumerRebalanceListener() {
            @Override
            public void onPartitionsRevoked(Collection<TopicPartition> partitions) {
                System.out.println("Revoked " + partitions + ", committing " + processed);
                consumer.commitSync(processed);
                partitions.forEach(processed::remove);
            }

            @Override
            public void onPartitionsAssigned(Collection<TopicPartition> partitions) {
                System.out.println("Assigned " + partitions);
            }
        };

        try {
            consumer.subscribe(List.of("payments"), listener);
            while (true) {
                for (ConsumerRecord<String, String> r : consumer.poll(Duration.ofMillis(500))) {
                    System.out.printf("[%s] p%d@%d %s%n", instance, r.partition(), r.offset(), r.value());
                    processed.put(new TopicPartition(r.topic(), r.partition()), new OffsetAndMetadata(r.offset() + 1));
                }
                consumer.commitAsync(new HashMap<>(processed), null);
            }
        } catch (WakeupException e) {
            // shutdown
        } finally {
            try {
                consumer.commitSync(processed);
            } finally {
                consumer.close();
            }
        }
    }
}
