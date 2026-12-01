package com.example.learn;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.common.errors.SerializationException;
import org.apache.kafka.common.serialization.Deserializer;
import org.apache.kafka.common.serialization.Serde;
import org.apache.kafka.common.serialization.Serdes;
import org.apache.kafka.common.serialization.Serializer;

import java.io.IOException;

/** JSON serializer, deserializer and Serde (both together, for Kafka Streams). Introduced in Level 5. */
public final class Json {

    // Ignore fields we don't know: a producer that ADDS a field must not break older consumers.
    static final ObjectMapper MAPPER = new ObjectMapper()
            .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);

    private Json() {
    }

    public static <T> Serializer<T> serializer() {
        return (topic, data) -> {
            try {
                return data == null ? null : MAPPER.writeValueAsBytes(data);
            } catch (IOException e) {
                throw new SerializationException(e);
            }
        };
    }

    public static <T> Deserializer<T> deserializer(Class<T> type) {
        return (topic, bytes) -> {
            try {
                return bytes == null ? null : MAPPER.readValue(bytes, type);
            } catch (IOException e) {
                throw new SerializationException("Not a valid " + type.getSimpleName(), e);
            }
        };
    }

    public static <T> Serde<T> serde(Class<T> type) {
        return Serdes.serdeFrom(serializer(), deserializer(type));
    }
}
