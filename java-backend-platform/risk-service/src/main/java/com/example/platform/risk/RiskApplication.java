package com.example.platform.risk;

import com.example.platform.common.events.Topics;
import org.apache.kafka.clients.admin.NewTopic;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.config.TopicBuilder;

@SpringBootApplication
public class RiskApplication {

    public static void main(String[] args) {
        SpringApplication.run(RiskApplication.class, args);
    }

    @Bean
    NewTopic riskAlertsTopic() {
        return TopicBuilder.name(Topics.RISK_ALERTS).partitions(3).replicas(Integer.getInteger("kafka.replication", 1)).build();
    }
}
