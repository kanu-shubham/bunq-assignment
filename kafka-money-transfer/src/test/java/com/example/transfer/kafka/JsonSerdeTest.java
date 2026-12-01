package com.example.transfer.kafka;

import com.example.transfer.model.RejectionReason;
import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;
import org.apache.kafka.common.errors.SerializationException;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.time.Instant;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class JsonSerdeTest {

    @Test
    void roundTripsRequestAndResult() {
        TransferRequest req = new TransferRequest("t1", "alice", "bob", 1234, "EUR",
                Instant.parse("2026-01-01T10:00:00Z"));
        byte[] bytes = JsonSerde.<TransferRequest>serializer().serialize("topic", req);
        assertEquals(req, JsonSerde.deserializer(TransferRequest.class).deserialize("topic", bytes));

        TransferResult res = TransferResult.rejected(req, RejectionReason.INSUFFICIENT_FUNDS);
        byte[] resBytes = JsonSerde.<TransferResult>serializer().serialize("topic", res);
        assertEquals(res, JsonSerde.deserializer(TransferResult.class).deserialize("topic", resBytes));
    }

    @Test
    void malformedJsonThrowsSerializationException() {
        byte[] garbage = "{not json".getBytes(StandardCharsets.UTF_8);
        assertThrows(SerializationException.class,
                () -> JsonSerde.deserializer(TransferRequest.class).deserialize("topic", garbage));
    }
}
