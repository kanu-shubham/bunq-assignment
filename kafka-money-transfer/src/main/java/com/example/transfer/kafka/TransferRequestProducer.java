package com.example.transfer.kafka;

import com.example.transfer.model.TransferRequest;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;

import java.util.concurrent.Future;

/**
 * Publishes transfer commands. The record key is the source account, so all
 * debits of one account go to the same partition and are processed in order.
 */
public class TransferRequestProducer implements AutoCloseable {

    private final Producer<String, TransferRequest> producer;

    public TransferRequestProducer(Producer<String, TransferRequest> producer) {
        this.producer = producer;
    }

    public Future<RecordMetadata> send(TransferRequest request) {
        return producer.send(new ProducerRecord<>(Topics.TRANSFER_REQUESTS, request.fromAccount(), request));
    }

    public void flush() {
        producer.flush();
    }

    @Override
    public void close() {
        producer.close();
    }
}
