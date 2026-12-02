package com.example.platform.risk;

import com.example.platform.common.events.EventEnvelope;
import com.example.platform.common.events.Topics;
import com.example.platform.common.events.TransferEvent;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class RiskListener {

    private static final Logger log = LoggerFactory.getLogger(RiskListener.class);
    private static final TypeReference<EventEnvelope<TransferEvent>> TYPE = new TypeReference<>() { };

    private final RiskService risk;
    private final ObjectMapper json;

    public RiskListener(RiskService risk, ObjectMapper json) {
        this.risk = risk;
        this.json = json;
    }

    @KafkaListener(topics = Topics.TRANSFERS, concurrency = "3")
    public void onTransfer(String value) throws Exception {
        EventEnvelope<TransferEvent> event;
        try {
            event = json.readValue(value, TYPE);
        } catch (Exception e) {
            log.warn("skipping unparseable event: {}", e.getMessage()); // the notifier dead-letters it
            return;
        }
        RiskService.Result r = risk.handle(event);
        if (r.alerted()) log.warn("velocity alert for account {} ({} transfers in window)", event.data().fromAccount(), r.count());
    }
}
