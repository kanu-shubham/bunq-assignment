package com.example.platform.common;

import com.example.platform.common.resilience.CircuitBreaker;
import com.example.platform.common.resilience.CircuitBreaker.State;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CircuitBreakerTest {

    private final AtomicLong now = new AtomicLong();
    private final CircuitBreaker breaker = new CircuitBreaker("test", 10, 4, 0.5, 1000,
            e -> !(e instanceof IllegalArgumentException), now::get);

    private void fail() {
        assertThatThrownBy(() -> breaker.call(() -> { throw new IOException("down"); }));
    }

    @Test
    void staysClosedBelowMinimumCalls() {
        for (int i = 0; i < 3; i++) fail();
        assertThat(breaker.state()).isEqualTo(State.CLOSED);
    }

    @Test
    void opensAtThresholdAndFailsFastWithoutCalling() throws Exception {
        breaker.call(() -> "ok");
        breaker.call(() -> "ok");
        fail();
        fail(); // 2 of 4 = 50%
        assertThat(breaker.state()).isEqualTo(State.OPEN);
        AtomicBoolean called = new AtomicBoolean();
        assertThatThrownBy(() -> breaker.call(() -> { called.set(true); return 1; })).isInstanceOf(CircuitBreaker.OpenException.class);
        assertThat(called).isFalse();
    }

    @Test
    void halfOpenSuccessCloses() throws Exception {
        for (int i = 0; i < 4; i++) fail();
        now.addAndGet(1000);
        assertThat(breaker.state()).isEqualTo(State.HALF_OPEN);
        breaker.call(() -> "ok");
        assertThat(breaker.state()).isEqualTo(State.CLOSED);
    }

    @Test
    void halfOpenFailureReopens() {
        for (int i = 0; i < 4; i++) fail();
        now.addAndGet(1000);
        fail();
        assertThat(breaker.state()).isEqualTo(State.OPEN);
    }

    @Test
    void halfOpenAllowsOneTrialAtATime() throws Exception {
        for (int i = 0; i < 4; i++) fail();
        now.addAndGet(1000);
        CountDownLatch inside = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<String> trial = exec.submit(() -> breaker.call(() -> { inside.countDown(); release.await(); return "ok"; }));
            inside.await();
            assertThatThrownBy(() -> breaker.call(() -> "second")).isInstanceOf(CircuitBreaker.OpenException.class);
            release.countDown();
            assertThat(trial.get()).isEqualTo("ok");
        }
        assertThat(breaker.state()).isEqualTo(State.CLOSED);
    }

    @Test
    void callerErrorsDoNotOpenTheCircuit() {
        for (int i = 0; i < 20; i++) {
            assertThatThrownBy(() -> breaker.call(() -> { throw new IllegalArgumentException("404"); }));
        }
        assertThat(breaker.state()).isEqualTo(State.CLOSED);
    }
}
