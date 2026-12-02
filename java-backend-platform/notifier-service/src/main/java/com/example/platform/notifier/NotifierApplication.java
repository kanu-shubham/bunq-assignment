package com.example.platform.notifier;

import com.example.platform.common.events.Topics;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.common.TopicPartition;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.config.TopicBuilder;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.ExponentialBackOff;

@SpringBootApplication
public class NotifierApplication {

    private static final Logger log = LoggerFactory.getLogger(NotifierApplication.class);

    public static void main(String[] args) {
        SpringApplication.run(NotifierApplication.class, args);
    }

    @Bean
    NewTopic deadLetterTopic() {
        return TopicBuilder.name(Topics.TRANSFERS_DLQ).partitions(1).replicas(Integer.getInteger("kafka.replication", 1)).build();
    }

    /**
     * RETRIES and DEAD LETTERS, the Spring Kafka way:
     * <ul>
     *   <li>a failing record is retried in place with exponential backoff (100, 200 ms),</li>
     *   <li>still failing: it is published to the DLQ topic with the exception in headers
     *       (kafka_dlt-exception-message, original topic/partition/offset) and the consumer
     *       moves on. One bad message never blocks its partition.</li>
     *   <li>a poison message (unparseable) is not retried at all: retrying can't fix it.</li>
     * </ul>
     */
    @Bean
    DefaultErrorHandler errorHandler(KafkaTemplate<String, String> kafka) {
        var recoverer = new DeadLetterPublishingRecoverer(kafka,
                (record, ex) -> new TopicPartition(Topics.TRANSFERS_DLQ, -1)); // -1: let the producer choose
        var backOff = new ExponentialBackOff(100, 2.0);
        backOff.setMaxAttempts(2); // 1 try + 2 retries
        var handler = new DefaultErrorHandler((record, ex) -> {
            log.error("sending record {}-{}@{} to DLQ: {}", record.topic(), record.partition(), record.offset(), ex.getMessage());
            recoverer.accept(record, ex);
        }, backOff);
        handler.addNotRetryableExceptions(PoisonMessageException.class);
        return handler;
    }
}
