package com.example.learn;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.producer.MockProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PaymentHandlerTest {

    private final MockProducer<String, byte[]> dlt =
            new MockProducer<>(true, new StringSerializer(), new ByteArraySerializer());
    private final List<Payment> processed = new ArrayList<>();
    private final PaymentHandler handler = new PaymentHandler(dlt, processed::add);

    private static ConsumerRecord<String, byte[]> rec(long offset, String value) {
        return new ConsumerRecord<>("payments", 0, offset, "alice", value.getBytes(StandardCharsets.UTF_8));
    }

    private static String header(ProducerRecord<String, byte[]> r, String name) {
        return new String(r.headers().lastHeader(name).value(), StandardCharsets.UTF_8);
    }

    @Test
    void validPaymentIsProcessed() {
        handler.handle(rec(0, "{\"paymentId\":\"p1\",\"fromAccount\":\"alice\",\"toAccount\":\"bob\",\"amountCents\":500,\"currency\":\"EUR\"}"));
        assertEquals(List.of(new Payment("p1", "alice", "bob", 500, "EUR")), processed);
        assertTrue(dlt.history().isEmpty());
    }

    @Test
    void brokenJsonGoesToDltWithOriginalBytesAndContext() {
        handler.handle(rec(7, "not json"));

        assertTrue(processed.isEmpty());
        ProducerRecord<String, byte[]> dead = dlt.history().get(0);
        assertEquals(PaymentHandler.DLT, dead.topic());
        assertArrayEquals("not json".getBytes(StandardCharsets.UTF_8), dead.value());
        assertTrue(header(dead, "error").startsWith("not valid JSON"));
        assertEquals("payments-0@7", header(dead, "source"));
    }

    @Test
    void unknownExtraFieldIsIgnored() {
        // a newer producer added "description"; this older consumer must still work
        handler.handle(rec(0, "{\"paymentId\":\"p9\",\"fromAccount\":\"a\",\"toAccount\":\"b\",\"amountCents\":5,\"currency\":\"EUR\",\"description\":\"rent\"}"));
        assertEquals(1, processed.size());
        assertTrue(dlt.history().isEmpty());
    }

    @Test
    void invalidAmountGoesToDlt() {
        handler.handle(rec(1, "{\"paymentId\":\"p2\",\"fromAccount\":\"a\",\"toAccount\":\"b\",\"amountCents\":-1,\"currency\":\"EUR\"}"));
        assertEquals("invalid amount", header(dlt.history().get(0), "error"));
    }

    @Test
    void poisonPillDoesNotStopLaterMessages() {
        handler.handle(rec(0, "garbage"));
        handler.handle(rec(1, "{\"paymentId\":\"p3\",\"fromAccount\":\"a\",\"toAccount\":\"b\",\"amountCents\":1,\"currency\":\"EUR\"}"));
        assertEquals(1, processed.size());
        assertEquals(1, dlt.history().size());
    }
}
