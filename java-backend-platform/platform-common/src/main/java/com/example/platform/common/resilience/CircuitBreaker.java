package com.example.platform.common.resilience;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.Callable;
import java.util.function.LongSupplier;
import java.util.function.Predicate;

/**
 * CIRCUIT BREAKER: stop calling a dependency that keeps failing.
 *
 * <pre>
 *   CLOSED ──(failure rate ≥ threshold over the last N calls)──▶ OPEN
 *   OPEN ──(reset timeout passed)──▶ HALF_OPEN (one trial call at a time)
 *   HALF_OPEN ──trial succeeds──▶ CLOSED     HALF_OPEN ──trial fails──▶ OPEN
 * </pre>
 *
 * While OPEN, calls fail in microseconds instead of each waiting for a timeout, which
 * protects the caller's threads and latency and gives the failing service room to recover.
 *
 * <p>Thread safety: many request threads use one breaker at once, so every state change
 * happens under the object's lock ({@code synchronized}). The protected call itself runs
 * OUTSIDE the lock, otherwise all callers would be serialised.
 * Production equivalent: Resilience4j's CircuitBreaker (count-based sliding window).
 */
public class CircuitBreaker {

    public enum State { CLOSED, OPEN, HALF_OPEN }

    public static class OpenException extends RuntimeException {
        public OpenException(String name) {
            super("Circuit '" + name + "' is open");
        }
    }

    private final String name;
    private final int windowSize;
    private final int minimumCalls;
    private final double failureRateThreshold;
    private final long resetTimeoutMillis;
    private final Predicate<Throwable> isFailure;
    private final LongSupplier clock;

    private State state = State.CLOSED;
    private final Deque<Boolean> window = new ArrayDeque<>(); // true = failure
    private long openedAt;
    private boolean trialInFlight;

    public CircuitBreaker(String name, int windowSize, int minimumCalls, double failureRateThreshold,
                          long resetTimeoutMillis, Predicate<Throwable> isFailure, LongSupplier clock) {
        this.name = name;
        this.windowSize = windowSize;
        this.minimumCalls = minimumCalls;
        this.failureRateThreshold = failureRateThreshold;
        this.resetTimeoutMillis = resetTimeoutMillis;
        this.isFailure = isFailure;
        this.clock = clock;
    }

    public static CircuitBreaker withDefaults(String name, Predicate<Throwable> isFailure) {
        return new CircuitBreaker(name, 20, 10, 0.5, 5_000, isFailure, System::currentTimeMillis);
    }

    public String name() {
        return name;
    }

    public synchronized State state() {
        if (state == State.OPEN && clock.getAsLong() - openedAt >= resetTimeoutMillis) {
            state = State.HALF_OPEN;
        }
        return state;
    }

    public <T> T call(Callable<T> task) throws Exception {
        State startState = acquirePermission();
        try {
            T result = task.call();
            onResult(false, startState);
            return result;
        } catch (Exception e) {
            onResult(isFailure.test(e), startState);
            throw e;
        }
    }

    private synchronized State acquirePermission() {
        State s = state();
        if (s == State.OPEN) throw new OpenException(name);
        if (s == State.HALF_OPEN) {
            if (trialInFlight) throw new OpenException(name);
            trialInFlight = true;
        }
        return s;
    }

    private synchronized void onResult(boolean failed, State startState) {
        if (startState == State.HALF_OPEN) {
            trialInFlight = false;
            if (failed) open();
            else close();
            return;
        }
        if (state != State.CLOSED) return; // another thread already opened it
        window.addLast(failed);
        if (window.size() > windowSize) window.removeFirst();
        if (window.size() >= minimumCalls) {
            long failures = window.stream().filter(f -> f).count();
            if ((double) failures / window.size() >= failureRateThreshold) open();
        }
    }

    /** Force CLOSED (operator action, e.g. from an admin endpoint; also used by tests). */
    public synchronized void reset() {
        trialInFlight = false;
        close();
    }

    private void open() {
        state = State.OPEN;
        openedAt = clock.getAsLong();
    }

    private void close() {
        state = State.CLOSED;
        window.clear();
    }
}
