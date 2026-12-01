package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;

import java.nio.charset.StandardCharsets;
import java.util.function.Consumer;

/**
 * Logic of Level 7, kept separate from the Kafka loop so it can be tested with MockProducer.
 * Good messages go to {@code onValid}; bad ones go to the dead-letter topic with the reason in headers.
 */
public class PaymentHandler {

    public static final String DLT = "payments.DLT";

    private final Producer<String, byte[]> dltProducer;
    private final Consumer<Payment> onValid;

    public PaymentHandler(Producer<String, byte[]> dltProducer, Consumer<Payment> onValid) {
        this.dltProducer = dltProducer;
        this.onValid = onValid;
    }

    /** Never throws for bad data: a poison pill must not block the partition. */
    public void handle(ConsumerRecord<String, byte[]> record) {
        Payment payment;
        try {
            payment = Json.deserializer(Payment.class).deserialize(record.topic(), record.value());
        } catch (RuntimeException e) {
            toDeadLetter(record, "not valid JSON: " + e.getMessage());
            return;
        }
        if (payment == null || payment.amountCents() <= 0) {
            toDeadLetter(record, "invalid amount");
            return;
        }
        onValid.accept(payment);
    }

    private void toDeadLetter(ConsumerRecord<String, byte[]> record, String reason) {
        ProducerRecord<String, byte[]> dead = new ProducerRecord<>(DLT, record.key(), record.value());
        // keep the original bytes untouched and explain in headers where it came from and why
        dead.headers().add("error", reason.getBytes(StandardCharsets.UTF_8));
        dead.headers().add("source", (record.topic() + "-" + record.partition() + "@" + record.offset())
                .getBytes(StandardCharsets.UTF_8));
        dltProducer.send(dead);
    }
}
