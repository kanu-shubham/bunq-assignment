package com.example.learn;

import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.StringSerializer;

import java.util.Properties;

/**
 * LEVEL 1: Your first producer.
 *
 * <p>GOAL: send text messages to a topic.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>A producer needs three settings: where Kafka is, and how to turn the key and the
 *       value into bytes (serializers). Kafka itself only stores bytes.</li>
 *   <li>A ProducerRecord is one message: topic + (optional) key + value.</li>
 *   <li>send() does not send immediately. It puts the message in a buffer and a
 *       background thread sends batches. flush() or close() waits until all are sent.</li>
 * </ul>
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L01_HelloProducer
 *
 * <p>EXERCISE: remove producer.close() (and the try-with-resources) and run again.
 * Some messages may never arrive. Why? (They were still in the buffer.)
 *
 * <p>INTERVIEW: "Is producer.send() synchronous?" No. It returns a Future immediately.
 */
public class L01_HelloProducer {

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());
        props.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());

        // try-with-resources: the producer is closed (and flushed) automatically at the end
        try (KafkaProducer<String, String> producer = new KafkaProducer<>(props)) {
            for (int i = 1; i <= 5; i++) {
                String value = "Hello Kafka #" + i;
                producer.send(new ProducerRecord<>("hello", value)); // no key: spread over partitions
                System.out.println("Queued: " + value);
            }
        }
        System.out.println("Done. All messages were flushed when the producer closed.");
    }
}
