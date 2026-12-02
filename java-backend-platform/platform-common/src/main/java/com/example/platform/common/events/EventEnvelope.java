package com.example.platform.common.events;

/** Every published event has this shape. {@code eventId} lets consumers drop duplicates. */
public record EventEnvelope<T>(String eventId, String type, String occurredAt, T data) {
}
