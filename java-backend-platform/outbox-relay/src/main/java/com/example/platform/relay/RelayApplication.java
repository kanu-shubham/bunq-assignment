package com.example.platform.relay;

import com.example.platform.common.events.Topics;
import org.apache.kafka.clients.admin.NewTopic;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.config.TopicBuilder;

@SpringBootApplication
public class RelayApplication {

    public static void main(String[] args) {
        SpringApplication.run(RelayApplication.class, args);
    }

    /**
     * Spring's KafkaAdmin creates this topic at startup if it is missing.
     * 6 partitions = up to 6 consumers per group in parallel. Keyed by account, so one
     * account's events stay in order. Replication 1 on a laptop; 3 in production.
     */
    @Bean
    NewTopic transfersTopic() {
        return TopicBuilder.name(Topics.TRANSFERS).partitions(6).replicas(Integer.getInteger("kafka.replication", 1)).build();
    }
}
