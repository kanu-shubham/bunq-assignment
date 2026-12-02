package com.example.platform.common;

import com.example.platform.common.context.RequestContext;
import com.example.platform.common.resilience.Retry;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class RetryTest {

    private static final Retry.Sleeper NO_SLEEP = ms -> { };

    @Test
    void backoffDoublesAndIsCapped() {
        assertThat(Retry.backoffDelay(1, 100, 1000, 0.999)).isEqualTo(99);
        assertThat(Retry.backoffDelay(2, 100, 1000, 0.999)).isEqualTo(199);
        assertThat(Retry.backoffDelay(3, 100, 1000, 0.999)).isEqualTo(399);
        assertThat(Retry.backoffDelay(20, 100, 1000, 0.999)).isEqualTo(999);
    }

    @Test
    void retriesUntilSuccess() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        String result = Retry.call(Retry.Policy.of(5, 10, 100, e -> true).withSleeper(NO_SLEEP), () -> {
            if (calls.incrementAndGet() < 3) throw new IOException("flaky");
            return "ok";
        });
        assertThat(result).isEqualTo("ok");
        assertThat(calls).hasValue(3);
    }

    @Test
    void givesUpAfterLastAttemptWithLastError() {
        AtomicInteger calls = new AtomicInteger();
        assertThatThrownBy(() -> Retry.call(Retry.Policy.of(3, 1, 1, e -> true).withSleeper(NO_SLEEP), () -> {
            throw new IOException("fail " + calls.incrementAndGet());
        })).hasMessage("fail 3");
    }

    @Test
    void doesNotRetryNonRetryableErrors() {
        AtomicInteger calls = new AtomicInteger();
        assertThatThrownBy(() -> Retry.call(Retry.Policy.of(5, 1, 1, e -> false).withSleeper(NO_SLEEP), () -> {
            calls.incrementAndGet();
            throw new IllegalArgumentException("400");
        }));
        assertThat(calls).hasValue(1);
    }

    static class TooManyRequests extends Exception implements Retry.RetryAfter {
        public long retryAfterMillis() {
            return 1234;
        }
    }

    @Test
    void honoursRetryAfterHint() throws Exception {
        List<Long> slept = new ArrayList<>();
        AtomicInteger calls = new AtomicInteger();
        Retry.call(Retry.Policy.of(2, 1, 1, e -> true).withSleeper(slept::add), () -> {
            if (calls.incrementAndGet() == 1) throw new TooManyRequests();
            return "ok";
        });
        assertThat(slept).containsExactly(1234L);
    }

    @Test
    void stopsWhenTheDeadlineWouldPass() {
        AtomicInteger calls = new AtomicInteger();
        RequestContext.set(new RequestContext("t", System.currentTimeMillis() + 50));
        try {
            assertThatThrownBy(() -> Retry.call(Retry.Policy.of(10, 1000, 1000, e -> true).withRandom(() -> 0.5).withSleeper(NO_SLEEP), () -> {
                calls.incrementAndGet();
                throw new IOException("down");
            }));
        } finally {
            RequestContext.clear();
        }
        assertThat(calls).as("a 500 ms backoff does not fit in a 50 ms budget").hasValue(1);
    }
}
