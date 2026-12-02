package com.example.platform.common.resilience;

import java.util.concurrent.Callable;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/**
 * BULKHEAD: at most N calls in flight; beyond that, wait a little or be rejected
 * ("load shedding").
 *
 * <p>With virtual threads you never run out of THREADS, but you still run out of database
 * connections, memory and downstream capacity. Accepting unlimited work makes every
 * request slow; rejecting the excess keeps the accepted ones fast.
 *
 * <p>A {@link Semaphore} does the check and the reservation in one atomic step
 * (tryAcquire). Doing "if (count &lt; max) count++" by hand is a race between threads.
 */
public class Bulkhead {

    public static class FullException extends RuntimeException {
        public FullException() {
            super("Too many concurrent requests");
        }
    }

    private final Semaphore permits;
    private final long maxWaitMillis;

    public Bulkhead(int maxConcurrent, long maxWaitMillis) {
        this.permits = new Semaphore(maxConcurrent, true); // fair: first come, first served
        this.maxWaitMillis = maxWaitMillis;
    }

    public int available() {
        return permits.availablePermits();
    }

    public boolean tryAcquire() {
        return permits.tryAcquire();
    }

    public void release() {
        permits.release();
    }

    public <T> T call(Callable<T> task) throws Exception {
        if (!permits.tryAcquire(maxWaitMillis, TimeUnit.MILLISECONDS)) throw new FullException();
        try {
            return task.call();
        } finally {
            permits.release();
        }
    }
}
