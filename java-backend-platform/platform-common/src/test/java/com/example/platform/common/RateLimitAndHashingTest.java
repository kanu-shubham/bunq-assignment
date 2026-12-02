package com.example.platform.common;

import com.example.platform.common.ratelimit.MemoryTokenBucket;
import com.example.platform.common.util.ConsistentHashRing;
import com.example.platform.common.util.Cursor;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class RateLimitAndHashingTest {

    @Test
    void tokenBucketAllowsBurstThenRefills() {
        AtomicLong now = new AtomicLong();
        MemoryTokenBucket bucket = new MemoryTokenBucket(5, 2, now::get);
        for (int i = 0; i < 5; i++) assertThat(bucket.tryAcquire("c").allowed()).isTrue();
        var denied = bucket.tryAcquire("c");
        assertThat(denied.allowed()).isFalse();
        assertThat(denied.retryAfterMillis()).isEqualTo(500);
        now.addAndGet(500);
        assertThat(bucket.tryAcquire("c").allowed()).isTrue();
        assertThat(bucket.tryAcquire("other").allowed()).as("per client").isTrue();
    }

    @Test
    void tokenBucketIsExactUnderConcurrency() {
        MemoryTokenBucket bucket = new MemoryTokenBucket(100, 0.0001);
        long allowed = IntStream.range(0, 1000).parallel().filter(i -> bucket.tryAcquire("c").allowed()).count();
        assertThat(allowed).isEqualTo(100);
    }

    @Test
    void ringSpreadsKeysEvenly() {
        ConsistentHashRing ring = new ConsistentHashRing(150);
        for (String n : new String[]{"a", "b", "c", "d"}) ring.add(n);
        Map<String, Integer> counts = new HashMap<>();
        for (int i = 0; i < 20_000; i++) counts.merge(ring.nodeFor("account-" + i), 1, Integer::sum);
        assertThat(counts.values()).allSatisfy(c -> assertThat(c).isBetween(4000, 6000));
    }

    @Test
    void addingANodeMovesAboutOneFifthOfKeysVersusMostWithModulo() {
        ConsistentHashRing ring = new ConsistentHashRing(150);
        for (String n : new String[]{"a", "b", "c", "d"}) ring.add(n);
        String[] before = IntStream.range(0, 10_000).mapToObj(i -> ring.nodeFor("account-" + i)).toArray(String[]::new);
        ring.add("e");
        long moved = IntStream.range(0, 10_000).filter(i -> !ring.nodeFor("account-" + i).equals(before[i])).count();
        assertThat(moved / 10_000.0).isBetween(0.12, 0.28);

        long modMoved = IntStream.range(0, 10_000).filter(i -> {
            int h = ("account-" + i).hashCode() & 0x7fffffff;
            return h % 4 != h % 5;
        }).count();
        assertThat(modMoved / 10_000.0).isGreaterThan(0.7);
    }

    @Test
    void cursorRoundTripsAndRejectsGarbage() {
        assertThat(Cursor.decode(Cursor.encode(123))).isEqualTo(123);
        assertThatThrownBy(() -> Cursor.decode("%%%")).isInstanceOf(IllegalArgumentException.class);
    }
}
