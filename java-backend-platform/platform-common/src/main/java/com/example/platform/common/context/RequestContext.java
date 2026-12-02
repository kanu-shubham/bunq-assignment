package com.example.platform.common.context;

import java.util.concurrent.Callable;

/**
 * The request id and deadline of the request the current thread is serving.
 *
 * <p>Java gives each request its own thread (a virtual thread here), so a ThreadLocal
 * follows the request through every method call without passing it as a parameter.
 *
 * <p>TRAP: a ThreadLocal does NOT follow work you hand to another thread (an executor,
 * CompletableFuture.supplyAsync). {@link #wrap(Callable)} captures the context and
 * restores it on the other thread. Forgetting this loses request ids in logs and drops
 * deadlines on fan-out calls. (Java 21's ScopedValue, still a preview feature, fixes it.)
 */
public record RequestContext(String requestId, long deadlineEpochMs) {

    public static final long NO_DEADLINE = Long.MAX_VALUE;
    private static final ThreadLocal<RequestContext> CURRENT = new ThreadLocal<>();

    public static RequestContext current() {
        return CURRENT.get();
    }

    public static void set(RequestContext ctx) {
        CURRENT.set(ctx);
    }

    /** Always clear in a finally block: platform threads are pooled and reused. */
    public static void clear() {
        CURRENT.remove();
    }

    /** Milliseconds left before the deadline (Long.MAX_VALUE if none). */
    public static long remainingMillis() {
        RequestContext ctx = CURRENT.get();
        if (ctx == null || ctx.deadlineEpochMs == NO_DEADLINE) return Long.MAX_VALUE;
        return Math.max(0, ctx.deadlineEpochMs - System.currentTimeMillis());
    }

    /** Captures the caller's context so it is available inside {@code task} on another thread. */
    public static <T> Callable<T> wrap(Callable<T> task) {
        RequestContext captured = CURRENT.get();
        return () -> {
            RequestContext previous = CURRENT.get();
            CURRENT.set(captured);
            try {
                return task.call();
            } finally {
                if (previous == null) CURRENT.remove();
                else CURRENT.set(previous);
            }
        };
    }
}
