package com.example.learn;

import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.apache.kafka.streams.StreamsConfig;
import org.apache.kafka.streams.TestInputTopic;
import org.apache.kafka.streams.TestOutputTopic;
import org.apache.kafka.streams.TopologyTestDriver;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class L11_StreamsFraudWindowTest {

    private static final Instant T0 = Instant.parse("2026-01-01T10:00:00Z");

    private TopologyTestDriver driver;
    private TestInputTopic<String, Payment> payments;
    private TestOutputTopic<String, String> alerts;

    @BeforeEach
    void setUp() {
        Properties props = new Properties();
        props.put(StreamsConfig.APPLICATION_ID_CONFIG, "test");
        props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, "dummy:9092");
        props.put(StreamsConfig.STATESTORE_CACHE_MAX_BYTES_CONFIG, 0);
        driver = new TopologyTestDriver(L11_StreamsFraudWindow.buildTopology(), props);
        payments = driver.createInputTopic("payments", new StringSerializer(), Json.<Payment>serializer());
        alerts = driver.createOutputTopic("fraud-alerts", new StringDeserializer(), new StringDeserializer());
    }

    @AfterEach
    void tearDown() {
        driver.close();
    }

    private void pay(String account, int secondsAfterT0) {
        payments.pipeInput(account, new Payment("p", account, "shop", 100, "EUR"), T0.plusSeconds(secondsAfterT0));
    }

    @Test
    void threePaymentsInAMinuteIsFine() {
        pay("alice", 0);
        pay("alice", 10);
        pay("alice", 20);
        assertTrue(alerts.isEmpty());
    }

    @Test
    void fourthPaymentInSameMinuteRaisesAlert() {
        pay("alice", 0);
        pay("alice", 10);
        pay("alice", 20);
        pay("alice", 30);

        List<String> values = alerts.readValuesToList();
        assertEquals(1, values.size());
        assertTrue(values.get(0).startsWith("ALERT alice: 4 payments"), values.get(0));
    }

    @Test
    void alertsOncePerWindowNotOncePerPayment() {
        for (int i = 0; i < 10; i++) {
            pay("alice", i);
        }
        assertEquals(1, alerts.readValuesToList().size());
    }

    @Test
    void paymentsSpreadOverMinutesDoNotAlert() {
        pay("alice", 0);
        pay("alice", 50);
        pay("alice", 70);   // next window
        pay("alice", 130);  // next window
        assertTrue(alerts.isEmpty());
    }

    @Test
    void accountsAreCountedSeparately() {
        for (int i = 0; i < 3; i++) {
            pay("alice", i);
            pay("bob", i);
        }
        assertTrue(alerts.isEmpty());
    }
}
