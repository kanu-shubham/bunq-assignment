package com.example.platform.notifier;

/** A message that can never be processed (bad JSON, missing fields). Not retried. */
public class PoisonMessageException extends RuntimeException {
    public PoisonMessageException(String message, Throwable cause) {
        super(message, cause);
    }
}
