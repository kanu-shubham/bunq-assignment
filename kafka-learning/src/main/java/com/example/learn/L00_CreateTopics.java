package com.example.learn;

import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.AdminClientConfig;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.common.errors.TopicExistsException;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;

/**
 * LEVEL 0: Create topics with the Admin client.
 *
 * <p>GOAL: understand that a topic has a NAME, a number of PARTITIONS and a
 * REPLICATION FACTOR, and that code can create topics.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>Partitions = how many pieces a topic is split into = max parallel consumers.</li>
 *   <li>Replication factor = how many brokers keep a copy. 1 for a laptop, 3 in production.</li>
 *   <li>Admin is the "management" client: create, delete and describe topics.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L00_CreateTopics
 *
 * <p>EXERCISE: change "payments" to 6 partitions on a fresh broker and describe it with
 * kafka-topics.sh --describe --topic payments.
 *
 * <p>INTERVIEW: "How do you choose the number of partitions?"
 * Target throughput divided by what one consumer can handle, with room to grow,
 * because adding partitions later changes which partition a key goes to.
 */
public class L00_CreateTopics {

    public static final String BOOTSTRAP =
            System.getenv().getOrDefault("KAFKA_BOOTSTRAP_SERVERS", "localhost:9092");

    public static void main(String[] args) throws Exception {
        short replicationFactor = 1; // single broker on a laptop
        List<NewTopic> topics = List.of(
                new NewTopic("hello", 3, replicationFactor),
                new NewTopic("payments", 3, replicationFactor),
                new NewTopic("payments-validated", 3, replicationFactor),
                new NewTopic("payments.DLT", 1, replicationFactor),
                new NewTopic("balances", 3, replicationFactor),
                new NewTopic("fraud-alerts", 1, replicationFactor));

        try (Admin admin = Admin.create(Map.of(AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG, BOOTSTRAP))) {
            for (NewTopic topic : topics) {
                try {
                    admin.createTopics(List.of(topic)).all().get(); // .get() waits for the answer
                    System.out.println("Created " + topic.name() + " with " + topic.numPartitions() + " partitions");
                } catch (ExecutionException e) {
                    if (e.getCause() instanceof TopicExistsException) {
                        System.out.println("Already exists: " + topic.name());
                    } else {
                        throw new RuntimeException(e.getCause());
                    }
                }
            }
            System.out.println("All topics: " + admin.listTopics().names().get());
        }
    }
}
