package com.example.platform.common.resilience;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntFunction;

/**
 * HEDGED REQUESTS: if the first attempt is slower than usual (e.g. slower than p95),
 * send a second one and take whichever answers first; cancel the loser.
 *
 * <p>Costs a few percent extra load (only slow calls are hedged) and removes most of the
 * tail, because tail latency is usually one slow machine or a GC pause, not every replica.
 * Only for idempotent reads. From Google's "The Tail at Scale" (Dean and Barroso, 2013).
 */
public final class Hedge {

    private static final ExecutorService EXECUTOR = Executors.newVirtualThreadPerTaskExecutor();

    private Hedge() {
    }

    public static <T> T call(IntFunction<T> attempt, long delayMillis, int maxHedges) throws Exception {
        int total = 1 + maxHedges;
        CompletableFuture<T> winner = new CompletableFuture<>();
        List<Future<?>> running = new ArrayList<>();
        AtomicInteger failures = new AtomicInteger();

        try {
            for (int i = 0; i < total && !winner.isDone(); i++) {
                final int n = i;
                synchronized (running) {
                    running.add(EXECUTOR.submit(() -> {
                        try {
                            winner.complete(attempt.apply(n));
                        } catch (RuntimeException e) {
                            if (failures.incrementAndGet() == total) winner.completeExceptionally(e);
                        }
                    }));
                }
                if (i < total - 1) {
                    try {
                        winner.get(delayMillis, TimeUnit.MILLISECONDS); // returns early if someone won
                    } catch (java.util.concurrent.TimeoutException slow) {
                        // still nothing after the delay: launch a hedge
                    } catch (ExecutionException failedFast) {
                        break;
                    }
                }
            }
            return winner.get();
        } catch (ExecutionException e) {
            throw e.getCause() instanceof Exception ex ? ex : new RuntimeException(e.getCause());
        } finally {
            synchronized (running) {
                running.forEach(f -> f.cancel(true)); // interrupt the losers
            }
        }
    }
}
