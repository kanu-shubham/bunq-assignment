package com.example.platform.common;

import com.example.platform.common.context.RequestContext;
import com.example.platform.common.resilience.Bulkhead;
import com.example.platform.common.resilience.Hedge;
import com.example.platform.common.resilience.SingleFlight;
import com.example.platform.common.resilience.TimeoutException;
import com.example.platform.common.resilience.Timeouts;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ConcurrencyPrimitivesTest {

    @Test
    void bulkheadNeverExceedsMaxConcurrent() throws Exception {
        Bulkhead bulkhead = new Bulkhead(3, 10_000);
        AtomicInteger running = new AtomicInteger();
        AtomicInteger peak = new AtomicInteger();
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<Object>> fs = new ArrayList<>();
            for (int i = 0; i < 30; i++) {
                fs.add(exec.submit(() -> bulkhead.call(() -> {
                    peak.accumulateAndGet(running.incrementAndGet(), Math::max);
                    Thread.sleep(5);
                    running.decrementAndGet();
                    return null;
                })));
            }
            for (Future<Object> f : fs) f.get();
        }
        assertThat(peak).hasValue(3);
    }

    @Test
    void bulkheadShedsLoadWhenFull() throws Exception {
        Bulkhead bulkhead = new Bulkhead(2, 0);
        AtomicInteger rejected = new AtomicInteger();
        CountDownLatch start = new CountDownLatch(1);
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (int i = 0; i < 10; i++) {
                exec.submit(() -> {
                    start.await();
                    try {
                        bulkhead.call(() -> { Thread.sleep(100); return null; });
                    } catch (Bulkhead.FullException e) {
                        rejected.incrementAndGet();
                    }
                    return null;
                });
            }
            start.countDown();
        }
        assertThat(rejected).hasValue(8);
    }

    @Test
    void singleFlightRunsOneLoadForManyConcurrentCallers() throws Exception {
        SingleFlight<Integer> flight = new SingleFlight<>();
        AtomicInteger loads = new AtomicInteger();
        CountDownLatch start = new CountDownLatch(1);
        List<Future<Integer>> results = new ArrayList<>();
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (int i = 0; i < 100; i++) {
                results.add(exec.submit(() -> {
                    start.await();
                    return flight.get("k", () -> {
                        loads.incrementAndGet();
                        sleep(50);
                        return 42;
                    });
                }));
            }
            start.countDown();
            for (Future<Integer> f : results) assertThat(f.get()).isEqualTo(42);
        }
        assertThat(loads).hasValue(1);
        assertThat(flight.size()).isZero();
    }

    @Test
    void timeoutCancelsSlowWorkWithAnInterrupt() {
        AtomicBoolean interrupted = new AtomicBoolean();
        assertThatThrownBy(() -> Timeouts.call(30, () -> {
            try {
                Thread.sleep(2_000);
            } catch (InterruptedException e) {
                interrupted.set(true);
            }
            return null;
        })).isInstanceOf(TimeoutException.class);
        sleep(50);
        assertThat(interrupted).isTrue();
    }

    @Test
    void hedgeBeatsASlowFirstAttemptAndCancelsIt() throws Exception {
        AtomicBoolean firstInterrupted = new AtomicBoolean();
        long started = System.nanoTime();
        String result = Hedge.call(attempt -> {
            if (attempt == 0) {
                try {
                    Thread.sleep(1_000);
                } catch (InterruptedException e) {
                    firstInterrupted.set(true);
                    throw new RuntimeException(e);
                }
                return "slow";
            }
            sleep(5);
            return "hedge";
        }, 20, 1);
        assertThat(result).isEqualTo("hedge");
        assertThat((System.nanoTime() - started) / 1_000_000).isLessThan(300);
        sleep(50);
        assertThat(firstInterrupted).isTrue();
    }

    @Test
    void hedgeSendsNothingExtraWhenFirstIsFast() throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        Hedge.call(a -> { attempts.incrementAndGet(); return "ok"; }, 50, 1);
        sleep(80);
        assertThat(attempts).hasValue(1);
    }

    @Test
    void hedgeFailsOnlyWhenEveryAttemptFailed() {
        AtomicInteger attempts = new AtomicInteger();
        assertThatThrownBy(() -> Hedge.call(a -> { attempts.incrementAndGet(); throw new IllegalStateException("down"); }, 10, 2))
                .hasMessage("down");
        assertThat(attempts).hasValue(3);
    }

    @Test
    void threadLocalContextIsLostOnAnotherThreadUnlessWrapped() throws Exception {
        RequestContext.set(new RequestContext("req-1", RequestContext.NO_DEADLINE));
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            Callable<String> read = () -> RequestContext.current() == null ? null : RequestContext.current().requestId();
            assertThat(exec.submit(read).get()).as("plain submit loses it").isNull();
            assertThat(exec.submit(RequestContext.wrap(read)).get()).as("wrapped keeps it").isEqualTo("req-1");
        } finally {
            RequestContext.clear();
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
