package com.example.platform.common.resilience;

import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * TIMEOUTS: every remote call needs one. A call without a timeout can hold a thread,
 * a connection and the caller's request forever, and the slowness spreads upstream.
 *
 * <p>Runs the task on a virtual thread and waits at most {@code millis}. On timeout the
 * task is cancelled with an interrupt: blocking I/O in the JDK reacts to interrupts, so
 * the work really stops instead of running on in the background.
 * (JDK HttpClient and JDBC also have their own timeouts; prefer those where available.)
 */
public final class Timeouts {

    private static final ExecutorService EXECUTOR = Executors.newVirtualThreadPerTaskExecutor();

    private Timeouts() {
    }

    public static <T> T call(long millis, Callable<T> task) throws Exception {
        Future<T> future = EXECUTOR.submit(task);
        try {
            return future.get(millis, TimeUnit.MILLISECONDS);
        } catch (java.util.concurrent.TimeoutException e) {
            future.cancel(true);
            throw new TimeoutException(millis);
        } catch (ExecutionException e) {
            throw e.getCause() instanceof Exception ex ? ex : new RuntimeException(e.getCause());
        } catch (InterruptedException e) {
            future.cancel(true);
            Thread.currentThread().interrupt();
            throw e;
        }
    }
}
