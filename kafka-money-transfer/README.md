# Kafka Money Transfer (Java)

A Kafka-based money transfer service in plain Java 17 with `kafka-clients`.
A transfer is sent as a command, processed **exactly once**, and answered with a result event.

```
 client ──TransferRequest──▶ [transfer-requests]  key = fromAccount
                                      │
                              TransferProcessor   (consume → validate → debit/credit → produce,
                                      │            all in one Kafka transaction)
                                      ▼
                             [transfer-results]   key = transferId  → COMPLETED / REJECTED(reason)
```

## Design decisions

| Concern | How it is handled |
|---|---|
| **No rounding errors** | Amounts are `long` cents, never `double`. |
| **Ordering per account** | Requests are keyed by `fromAccount`, so all debits of one account land on one partition and are processed in order. |
| **No lost messages** | Producer uses `acks=all`, idempotence and unlimited retries. The consumer never auto-commits. |
| **Exactly-once** | Each polled batch runs in one producer transaction: result records **and** consumer offsets are committed together (`sendOffsetsToTransaction`). Consumers use `isolation.level=read_committed`. |
| **Retries and replays** | `transferId` is an idempotency key. `TransferService` remembers each result and returns it again for a duplicate, so a client retry or a replay after an aborted transaction never moves money twice and always emits the same result. |
| **Failure handling** | A transient `KafkaException` aborts the transaction and rewinds the consumer to the last committed offset. A fenced or broken producer (`ProducerFencedException` etc.) stops the processor. |
| **Validation** | Positive amount, different accounts, both accounts exist, same currency, sufficient funds. Rejections come back as events with a `RejectionReason`; balances do not change. |
| **Thread safety** | Ledger moves and the idempotency check are synchronized; a concurrency test checks that money is conserved and no account goes negative. |
| **Testability** | Business logic (`TransferService`) has no Kafka code. The processor takes `Consumer`/`Producer` interfaces, so tests use Kafka's `MockConsumer`/`MockProducer` without a broker. |

## Layout

```
src/main/java/com/example/transfer/
├── MoneyTransferApp.java         CLI: processor | send | demo | results
├── model/                        TransferRequest, TransferResult, TransferStatus, RejectionReason
├── ledger/                       Ledger interface, InMemoryLedger, Account
├── service/TransferService.java  validation + idempotent transfer logic
└── kafka/                        KafkaConfig, JsonSerde, Topics,
                                  TransferRequestProducer, TransferProcessor
src/test/java/...                 TransferServiceTest, TransferProcessorTest, JsonSerdeTest
```

## Run

Tests (no broker needed):

```bash
mvn test
```

Start Kafka and create the topics:

```bash
docker compose up -d
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic transfer-requests --partitions 3
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic transfer-results --partitions 3
```

Build, then use three terminals:

```bash
mvn package
java -jar target/kafka-money-transfer-1.0.0-all.jar processor   # terminal 1
java -jar target/kafka-money-transfer-1.0.0-all.jar results     # terminal 2
java -jar target/kafka-money-transfer-1.0.0-all.jar demo        # terminal 3
java -jar target/kafka-money-transfer-1.0.0-all.jar send alice bob 1500
```

The processor starts with `alice=100.00`, `bob=50.00` and `carol=0.00` EUR and prints the final balances on Ctrl+C.
Set `KAFKA_BOOTSTRAP_SERVERS` to point at another broker.

## Going to production

- **Persistent ledger.** Replace `InMemoryLedger` and the in-memory idempotency map with a database. Write the balance update and the `processed_transfers(transfer_id, result)` row in one DB transaction (or use the transactional outbox pattern), because a DB write is not part of the Kafka transaction.
- **Scaling out.** With several processor instances, a credit to account B can be handled by another instance than B's debits. Either keep a shared transactional database, or split the transfer into a saga: `debit` (keyed by source) → `credit` (keyed by destination) → compensating `refund` if the credit fails.
- **Transactional ids.** Give each instance a unique, stable `transactional.id` so a restarted instance fences its zombie predecessor.
- **Schemas and errors.** Use Avro or Protobuf with a schema registry, and send messages that cannot be deserialized to a dead-letter topic.
