package com.example.learn;

import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.LongDeserializer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.apache.kafka.streams.StreamsConfig;
import org.apache.kafka.streams.TestInputTopic;
import org.apache.kafka.streams.TestOutputTopic;
import org.apache.kafka.streams.TopologyTestDriver;
import org.apache.kafka.streams.errors.LogAndContinueExceptionHandler;
import org.apache.kafka.streams.state.KeyValueStore;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;

class L10_StreamsBalancesTest {

    private TopologyTestDriver driver;
    private TestInputTopic<String, Payment> payments;
    private TestOutputTopic<String, Long> balances;

    @BeforeEach
    void setUp() {
        Properties props = new Properties();
        props.put(StreamsConfig.APPLICATION_ID_CONFIG, "test");
        props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, "dummy:9092");
        props.put(StreamsConfig.DEFAULT_DESERIALIZATION_EXCEPTION_HANDLER_CLASS_CONFIG,
                LogAndContinueExceptionHandler.class);
        driver = new TopologyTestDriver(L10_StreamsBalances.buildTopology(), props);
        payments = driver.createInputTopic("payments", new StringSerializer(), Json.<Payment>serializer());
        balances = driver.createOutputTopic("balances", new StringDeserializer(), new LongDeserializer());
    }

    @AfterEach
    void tearDown() {
        driver.close();
    }

    @Test
    void keepsRunningNetBalancePerAccount() {
        payments.pipeInput("alice", new Payment("1", "alice", "bob", 2_500, "EUR"));
        payments.pipeInput("bob", new Payment("2", "bob", "carol", 1_000, "EUR"));
        payments.pipeInput("alice", new Payment("3", "alice", "carol", 500, "EUR"));

        Map<String, Long> latest = balances.readKeyValuesToMap(); // last value per key
        assertEquals(-3_000L, latest.get("alice"));
        assertEquals(1_500L, latest.get("bob"));
        assertEquals(1_500L, latest.get("carol"));

        KeyValueStore<String, Long> store = driver.getKeyValueStore("balances-store");
        assertEquals(-3_000L, store.get("alice"));
    }

    @Test
    void skipsPoisonPillAndKeepsGoing() {
        driver.createInputTopic("payments", new StringSerializer(), new ByteArraySerializer())
                .pipeInput("alice", "this is not json".getBytes(StandardCharsets.UTF_8));
        payments.pipeInput("alice", new Payment("1", "alice", "bob", 100, "EUR"));

        assertEquals(-100L, balances.readKeyValuesToMap().get("alice"));
    }

    @Test
    void ignoresInvalidAmounts() {
        payments.pipeInput("alice", new Payment("1", "alice", "bob", -10, "EUR"));
        assertEquals(true, balances.isEmpty());
    }
}
