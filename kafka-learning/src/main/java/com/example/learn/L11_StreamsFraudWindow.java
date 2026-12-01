package com.example.learn;

import org.apache.kafka.common.serialization.Serdes;
import org.apache.kafka.streams.KafkaStreams;
import org.apache.kafka.streams.KeyValue;
import org.apache.kafka.streams.StreamsBuilder;
import org.apache.kafka.streams.StreamsConfig;
import org.apache.kafka.streams.errors.LogAndContinueExceptionHandler;
import org.apache.kafka.streams.Topology;
import org.apache.kafka.streams.kstream.Consumed;
import org.apache.kafka.streams.kstream.Grouped;
import org.apache.kafka.streams.kstream.Produced;
import org.apache.kafka.streams.kstream.TimeWindows;

import java.time.Duration;
import java.util.Properties;

/**
 * LEVEL 11: Real-time fraud detection with time windows.
 *
 * <p>GOAL: raise an alert when one account makes more than 3 payments within one minute.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>A WINDOW groups events by time: here tumbling (non-overlapping) 1-minute windows.
 *       Other kinds: hopping (overlapping) and session (gap-based) windows.</li>
 *   <li>Time is EVENT time: the record's timestamp, not the clock of the machine.
 *       Late events can be accepted with a grace period; here there is none.</li>
 *   <li>count() per (account, window) is a windowed KTable. Every update flows on, so we
 *       keep only the update where the count first goes over the limit: one alert per
 *       account per window, not one per payment.</li>
 *   <li>Payments are already keyed by fromAccount (Level 3), so no repartition is needed.</li>
 *   <li>This is how banks score card payments in milliseconds, before or right after they
 *       happen, instead of in a nightly batch job.</li>
 * </ul>
 * Tested with TopologyTestDriver in L11_StreamsFraudWindowTest.
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L11_StreamsFraudWindow
 * Then run L06 (1,000 payments over 20 accounts in about a second) and read "fraud-alerts".
 *
 * <p>EXERCISE: alert instead when the TOTAL amount in 10 minutes exceeds 1,000.00 EUR
 * (use aggregate instead of count, and a hopping window).
 *
 * <p>INTERVIEW: "Event time or processing time?" Event time, so replays and late data give
 * the same answer; use a grace period for late arrivals.
 */
public class L11_StreamsFraudWindow {

    public static final int MAX_PAYMENTS_PER_MINUTE = 3;

    public static Topology buildTopology() {
        StreamsBuilder builder = new StreamsBuilder();
        builder.stream("payments", Consumed.with(Serdes.String(), Json.serde(Payment.class)))
                .filter((account, pay) -> pay != null)
                .groupByKey(Grouped.with(Serdes.String(), Json.serde(Payment.class)))
                .windowedBy(TimeWindows.ofSizeWithNoGrace(Duration.ofMinutes(1)))
                .count()
                .toStream()
                // == limit + 1: alert once, when the account first crosses the limit in this window,
                // instead of again on every later payment
                .filter((window, count) -> count != null && count == MAX_PAYMENTS_PER_MINUTE + 1)
                .map((window, count) -> KeyValue.pair(window.key(),
                        "ALERT " + window.key() + ": " + count + " payments in the minute starting "
                                + window.window().startTime()))
                .to("fraud-alerts", Produced.with(Serdes.String(), Serdes.String()));
        return builder.build();
    }

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(StreamsConfig.APPLICATION_ID_CONFIG, "fraud-detector");
        props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(StreamsConfig.STATESTORE_CACHE_MAX_BYTES_CONFIG, 0); // emit every update (demo)
        props.put(StreamsConfig.consumerPrefix("auto.offset.reset"), "earliest");
        // A message that cannot be deserialized (a poison pill, see Level 7) is logged and skipped.
        // The default handler stops the whole application on the first bad message.
        props.put(StreamsConfig.DEFAULT_DESERIALIZATION_EXCEPTION_HANDLER_CLASS_CONFIG,
                LogAndContinueExceptionHandler.class);

        KafkaStreams streams = new KafkaStreams(buildTopology(), props);
        Runtime.getRuntime().addShutdownHook(new Thread(streams::close));
        streams.start();
    }
}
