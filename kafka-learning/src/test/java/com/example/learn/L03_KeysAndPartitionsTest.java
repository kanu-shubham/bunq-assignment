package com.example.learn;

import org.apache.kafka.clients.producer.internals.BuiltInPartitioner;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.assertEquals;

class L03_KeysAndPartitionsTest {

    @Test
    void sameKeyAlwaysSamePartition() {
        int first = L03_KeysAndPartitions.partitionFor("alice", 3);
        for (int i = 0; i < 100; i++) {
            assertEquals(first, L03_KeysAndPartitions.partitionFor("alice", 3));
        }
    }

    @Test
    void ourFormulaMatchesKafkasPartitioner() {
        // BuiltInPartitioner.partitionForKey is what KafkaProducer uses for records with a key
        for (String key : List.of("alice", "bob", "carol", "dave", "erin")) {
            assertEquals(BuiltInPartitioner.partitionForKey(key.getBytes(StandardCharsets.UTF_8), 3),
                    L03_KeysAndPartitions.partitionFor(key, 3), key);
        }
    }

    @Test
    void changingPartitionCountMovesSomeKeys() {
        long moved = IntStream.range(0, 1000)
                .filter(i -> L03_KeysAndPartitions.partitionFor("acct-" + i, 3)
                        != L03_KeysAndPartitions.partitionFor("acct-" + i, 4))
                .count();
        // most keys change partition: per-key ordering breaks while old and new data mix
        assertEquals(true, moved > 500, "moved " + moved);
    }
}
