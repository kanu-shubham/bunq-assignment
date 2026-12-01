package com.example.learn;

import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.serialization.StringSerializer;
import org.apache.kafka.common.utils.Utils;

import java.nio.charset.StandardCharsets;
import java.util.Properties;

/**
 * LEVEL 3: Keys decide the partition, and the partition decides the order.
 *
 * <p>GOAL: prove that the same key always lands on the same partition.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>Default rule: partition = positive(murmur2(keyBytes)) % numberOfPartitions.
 *       See {@link #partitionFor(String, int)}, which repeats Kafka's own formula.</li>
 *   <li>Order is guaranteed only INSIDE a partition. So "all of alice's payments in
 *       order" needs key = "alice".</li>
 *   <li>Change the partition count and the formula gives different answers: that is
 *       why adding partitions later breaks per-key ordering.</li>
 *   <li>send(...).get() waits for the broker's answer (slow, but shows the metadata).</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L03_KeysAndPartitions
 *
 * <p>EXERCISE: one huge customer sends 90% of messages. What happens to their
 * partition? (It becomes a "hot partition"; one consumer does most of the work.)
 *
 * <p>INTERVIEW: "Does Kafka guarantee order?" Per partition, yes. Across a topic, no.
 */
public class L03_KeysAndPartitions {

    /** Kafka's default partitioner formula for a record with a key. */
    public static int partitionFor(String key, int numPartitions) {
        byte[] bytes = key.getBytes(StandardCharsets.UTF_8);
        return Utils.toPositive(Utils.murmur2(bytes)) % numPartitions;
    }

    public static void main(String[] args) throws Exception {
        Properties props = new Properties();
        props.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());
        props.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());

        String[] accounts = {"alice", "bob", "carol", "alice", "bob", "alice"};
        try (KafkaProducer<String, String> producer = new KafkaProducer<>(props)) {
            for (int i = 0; i < accounts.length; i++) {
                String key = accounts[i];
                RecordMetadata meta = producer.send(
                        new ProducerRecord<>("hello", key, key + " payment #" + i)).get();
                System.out.printf("key=%-6s -> partition %d, offset %d (formula says %d)%n",
                        key, meta.partition(), meta.offset(), partitionFor(key, 3));
            }
        }
    }
}
