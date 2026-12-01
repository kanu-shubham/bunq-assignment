package com.example.transfer;

import com.example.transfer.kafka.JsonSerde;
import com.example.transfer.kafka.KafkaConfig;
import com.example.transfer.kafka.Topics;
import com.example.transfer.kafka.TransferProcessor;
import com.example.transfer.kafka.TransferRequestProducer;
import com.example.transfer.ledger.InMemoryLedger;
import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;
import com.example.transfer.service.TransferService;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * Entry point.
 *
 * <pre>
 *   processor           run the transfer processor (Ctrl+C to stop)
 *   send FROM TO CENTS  publish one transfer request in EUR
 *   demo                publish a set of sample transfers
 *   results             print transfer results as they arrive
 * </pre>
 * The broker address comes from KAFKA_BOOTSTRAP_SERVERS (default localhost:9092).
 */
public final class MoneyTransferApp {

    private MoneyTransferApp() {
    }

    public static void main(String[] args) throws Exception {
        String bootstrap = System.getenv().getOrDefault("KAFKA_BOOTSTRAP_SERVERS", "localhost:9092");
        String command = args.length > 0 ? args[0] : "help";
        switch (command) {
            case "processor" -> runProcessor(bootstrap);
            case "send" -> {
                if (args.length != 4) {
                    usage();
                    return;
                }
                send(bootstrap, List.of(request(args[1], args[2], Long.parseLong(args[3]))));
            }
            case "demo" -> send(bootstrap, List.of(
                    request("alice", "bob", 2_500),        // completes
                    request("bob", "carol", 1_000),        // completes
                    request("carol", "alice", 999_999_00), // insufficient funds
                    request("alice", "alice", 100),        // same account
                    request("alice", "mallory", 100),      // unknown destination
                    request("alice", "bob", -5)));         // invalid amount
            case "results" -> printResults(bootstrap);
            default -> usage();
        }
    }

    private static void runProcessor(String bootstrap) {
        InMemoryLedger ledger = new InMemoryLedger();
        ledger.open("alice", "EUR", 10_000);
        ledger.open("bob", "EUR", 5_000);
        ledger.open("carol", "EUR", 0);

        TransferProcessor processor = new TransferProcessor(
                new KafkaConsumer<>(KafkaConfig.consumer(bootstrap, "transfer-processor"),
                        new StringDeserializer(), JsonSerde.deserializer(TransferRequest.class)),
                new KafkaProducer<>(KafkaConfig.transactionalProducer(bootstrap, "transfer-processor-1"),
                        new StringSerializer(), JsonSerde.<TransferResult>serializer()),
                new TransferService(ledger));

        Thread worker = new Thread(processor, "transfer-processor");
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            processor.shutdown();
            try {
                worker.join(5_000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            ledger.find("alice").ifPresent(a -> System.out.println("Final: " + a));
            ledger.find("bob").ifPresent(a -> System.out.println("Final: " + a));
            ledger.find("carol").ifPresent(a -> System.out.println("Final: " + a));
        }));
        processor.start();
        worker.start();
        System.out.println("Processor running on " + bootstrap + " (accounts: alice=100.00, bob=50.00, carol=0.00 EUR)");
    }

    private static void send(String bootstrap, List<TransferRequest> requests) throws Exception {
        try (TransferRequestProducer producer = new TransferRequestProducer(
                new KafkaProducer<>(KafkaConfig.producer(bootstrap),
                        new StringSerializer(), JsonSerde.<TransferRequest>serializer()))) {
            for (TransferRequest r : requests) {
                producer.send(r).get();
                System.out.printf("Sent %s: %s -> %s %d cents%n", r.transferId(), r.fromAccount(), r.toAccount(), r.amountCents());
            }
        }
    }

    private static void printResults(String bootstrap) {
        try (KafkaConsumer<String, TransferResult> consumer = new KafkaConsumer<>(
                KafkaConfig.consumer(bootstrap, "results-printer-" + UUID.randomUUID()),
                new StringDeserializer(), JsonSerde.deserializer(TransferResult.class))) {
            consumer.subscribe(List.of(Topics.TRANSFER_RESULTS));
            while (true) {
                for (ConsumerRecord<String, TransferResult> rec : consumer.poll(Duration.ofSeconds(1))) {
                    System.out.println(rec.value());
                }
            }
        }
    }

    private static TransferRequest request(String from, String to, long cents) {
        return new TransferRequest(UUID.randomUUID().toString(), from, to, cents, "EUR", Instant.now());
    }

    private static void usage() {
        System.out.println("""
                Usage: java -jar kafka-money-transfer-1.0.0-all.jar <command>
                  processor           run the transfer processor
                  send FROM TO CENTS  publish one EUR transfer request
                  demo                publish sample transfers
                  results             print transfer results""");
    }
}
