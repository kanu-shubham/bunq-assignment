package com.example.transfer.model;

import java.time.Instant;

/**
 * Outcome event for a {@link TransferRequest}, published to the results topic.
 * {@code reason} is null when the transfer completed.
 */
public record TransferResult(
        String transferId,
        String fromAccount,
        String toAccount,
        long amountCents,
        String currency,
        TransferStatus status,
        RejectionReason reason,
        Instant processedAt) {

    public static TransferResult completed(TransferRequest r) {
        return new TransferResult(r.transferId(), r.fromAccount(), r.toAccount(),
                r.amountCents(), r.currency(), TransferStatus.COMPLETED, null, Instant.now());
    }

    public static TransferResult rejected(TransferRequest r, RejectionReason reason) {
        return new TransferResult(r.transferId(), r.fromAccount(), r.toAccount(),
                r.amountCents(), r.currency(), TransferStatus.REJECTED, reason, Instant.now());
    }
}
