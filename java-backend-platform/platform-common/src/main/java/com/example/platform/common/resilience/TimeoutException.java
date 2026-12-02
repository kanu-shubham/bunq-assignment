package com.example.platform.common.resilience;

public class TimeoutException extends RuntimeException {
    public TimeoutException(long millis) {
        super("Timed out after " + millis + " ms");
    }
}
