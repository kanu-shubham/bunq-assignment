package com.example.platform.common.resilience;

import com.example.platform.common.context.RequestContext;

import java.util.concurrent.Callable;
import java.util.function.DoubleSupplier;
import java.util.function.Predicate;

/**
 * RETRIES with exponential backoff and FULL JITTER.
 *
 * <ul>
 *   <li>Exponential: wait up to 100, 200, 400 ms... so a struggling service can recover.</li>
 *   <li>Full jitter: a random wait between 0 and that cap. Without it, clients that failed
 *       together retry together, in waves (thundering herd).</li>
 *   <li>Only retry what can succeed later (I/O errors, 5xx, 429), and only idempotent
 *       requests: retrying a non-idempotent POST can do the work twice.</li>
 *   <li>Never sleep past the request's deadline.</li>
 * </ul>
 */
public final class Retry {

    /** An error that tells us when to retry (e.g. HTTP 429 Retry-After). */
    public interface RetryAfter {
        long retryAfterMillis();
    }

    public interface Sleeper {
        void sleep(long millis) throws InterruptedException;
    }

    public record Policy(int attempts, long baseMillis, long maxMillis, Predicate<Throwable> retryable,
                         DoubleSupplier random, Sleeper sleeper) {

        public static Policy of(int attempts, long baseMillis, long maxMillis, Predicate<Throwable> retryable) {
            return new Policy(attempts, baseMillis, maxMillis, retryable, Math::random, Thread::sleep);
        }

        public Policy withSleeper(Sleeper s) {
            return new Policy(attempts, baseMillis, maxMillis, retryable, random, s);
        }

        public Policy withRandom(DoubleSupplier r) {
            return new Policy(attempts, baseMillis, maxMillis, retryable, r, sleeper);
        }
    }

    private Retry() {
    }

    public static long backoffDelay(int attempt, long baseMillis, long maxMillis, double random) {
        long cap = Math.min(maxMillis, baseMillis * (1L << Math.min(30, attempt - 1)));
        return (long) (random * cap);
    }

    public static <T> T call(Policy policy, Callable<T> task) throws Exception {
        for (int attempt = 1; ; attempt++) {
            try {
                return task.call();
            } catch (Exception e) {
                if (attempt >= policy.attempts() || !policy.retryable().test(e)) throw e;
                long delay = e instanceof RetryAfter ra && ra.retryAfterMillis() > 0
                        ? ra.retryAfterMillis()
                        : backoffDelay(attempt, policy.baseMillis(), policy.maxMillis(), policy.random().getAsDouble());
                if (delay >= RequestContext.remainingMillis()) throw e; // no time left for another try
                policy.sleeper().sleep(delay);
            }
        }
    }
}
