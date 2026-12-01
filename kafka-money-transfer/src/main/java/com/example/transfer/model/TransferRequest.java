package com.example.transfer.model;

import java.time.Instant;
import java.util.Objects;

/**
 * Command asking to move money between two accounts.
 *
 * <p>Amounts are in minor units (cents) to avoid floating-point rounding errors.
 * {@code transferId} is the idempotency key: the client generates it once, and
 * replays of the same id never move money twice.
 */
public record TransferRequest(
        String transferId,
        String fromAccount,
        String toAccount,
        long amountCents,
        String currency,
        Instant requestedAt) {

    public TransferRequest {
        Objects.requireNonNull(transferId, "transferId");
        Objects.requireNonNull(fromAccount, "fromAccount");
        Objects.requireNonNull(toAccount, "toAccount");
        Objects.requireNonNull(currency, "currency");
        if (requestedAt == null) {
            requestedAt = Instant.now();
        }
    }
}
