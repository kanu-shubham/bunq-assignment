package com.example.platform.spring;

import com.example.platform.common.resilience.Retry;

/** A dependency answered 5xx or 429. Carries Retry-After so retries can honour it. */
public class UpstreamException extends RuntimeException implements Retry.RetryAfter {

    private final int status;
    private final long retryAfterMillis;

    public UpstreamException(String target, int status, long retryAfterMillis) {
        super(target + " responded " + status);
        this.status = status;
        this.retryAfterMillis = retryAfterMillis;
    }

    /** The dependency could not be reached at all (connection refused, reset). Reported as 502. */
    public static UpstreamException unreachable(String target, Throwable cause) {
        UpstreamException e = new UpstreamException(target, 502, 0);
        e.initCause(cause);
        return e;
    }

    public int status() {
        return status;
    }

    @Override
    public long retryAfterMillis() {
        return retryAfterMillis;
    }
}
