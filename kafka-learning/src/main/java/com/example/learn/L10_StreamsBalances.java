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
import org.apache.kafka.streams.kstream.Materialized;
import org.apache.kafka.streams.kstream.Produced;

import java.util.List;
import java.util.Properties;

/**
 * LEVEL 10: Kafka Streams: a live balance per account.
 *
 * <p>GOAL: replace a hand-written consume/produce loop with a few lines of stream processing.
 *
 * <p>KEY IDEAS
 * <ul>
 *   <li>KStream = an endless stream of events ("alice paid bob 25.00").</li>
 *   <li>KTable = the latest value per key ("alice's balance is now -25.00"). A table is a
 *       stream "summed up"; a stream is a table's change log.</li>
 *   <li>flatMap: one payment becomes two entries: (from, -amount) and (to, +amount).
 *       The key changes, so Streams repartitions automatically (an internal topic) so
 *       that all entries for one account meet on the same instance.</li>
 *   <li>groupByKey + reduce keeps a running total in a local state store (RocksDB),
 *       backed up to a changelog topic in Kafka, so it survives crashes.</li>
 *   <li>processing.guarantee=exactly_once_v2: Streams does the Level 9 transaction work for you.</li>
 *   <li>Scaling: run more copies with the same application.id; partitions are shared out.</li>
 * </ul>
 * The topology is in {@link #buildTopology()} and is tested with TopologyTestDriver
 * (no broker needed) in L10_StreamsBalancesTest.
 *
 * <p>RUN: mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L10_StreamsBalances
 * Then run L05 or L06 to create payments, and read "balances":
 * kafka-console-consumer.sh --topic balances --from-beginning --property print.key=true
 * --value-deserializer org.apache.kafka.common.serialization.LongDeserializer --bootstrap-server localhost:9092
 *
 * <p>EXERCISE: also count payments per account (a second KTable) and write it to "payment-counts".
 *
 * <p>INTERVIEW: "KStream vs KTable?" Events vs the current state per key.
 */
public class L10_StreamsBalances {

    public static Topology buildTopology() {
        StreamsBuilder builder = new StreamsBuilder();
        builder.stream("payments", Consumed.with(Serdes.String(), Json.serde(Payment.class)))
                .filter((key, pay) -> pay != null && pay.amountCents() > 0)
                .flatMap((key, pay) -> List.of(
                        KeyValue.pair(pay.fromAccount(), -pay.amountCents()),   // money out
                        KeyValue.pair(pay.toAccount(), pay.amountCents())))     // money in
                .groupByKey(Grouped.with(Serdes.String(), Serdes.Long()))
                .reduce(Long::sum, Materialized.as("balances-store"))
                .toStream()
                .to("balances", Produced.with(Serdes.String(), Serdes.Long()));
        return builder.build();
    }

    public static void main(String[] args) {
        Properties props = new Properties();
        props.put(StreamsConfig.APPLICATION_ID_CONFIG, "balance-calculator"); // also the group id
        props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, L00_CreateTopics.BOOTSTRAP);
        props.put(StreamsConfig.PROCESSING_GUARANTEE_CONFIG, StreamsConfig.EXACTLY_ONCE_V2);
        props.put(StreamsConfig.consumerPrefix("auto.offset.reset"), "earliest");
        // A message that cannot be deserialized (a poison pill, see Level 7) is logged and skipped.
        // The default handler stops the whole application on the first bad message.
        props.put(StreamsConfig.DEFAULT_DESERIALIZATION_EXCEPTION_HANDLER_CLASS_CONFIG,
                LogAndContinueExceptionHandler.class);

        Topology topology = buildTopology();
        System.out.println(topology.describe()); // prints the processing graph: read it!

        KafkaStreams streams = new KafkaStreams(topology, props);
        Runtime.getRuntime().addShutdownHook(new Thread(streams::close));
        streams.start();
    }
}
