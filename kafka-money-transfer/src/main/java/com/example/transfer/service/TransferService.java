package com.example.transfer.service;

import com.example.transfer.ledger.Account;
import com.example.transfer.ledger.Ledger;
import com.example.transfer.model.RejectionReason;
import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Business logic for a transfer, with no Kafka code in it.
 *
 * <p>Idempotent: the first result for a {@code transferId} is remembered and returned
 * again for any replay, so a message redelivered after a crash or a transaction abort
 * never moves money twice and always produces the same result event.
 */
public class TransferService {

    private final Ledger ledger;
    private final Map<String, TransferResult> processed = new ConcurrentHashMap<>();

    public TransferService(Ledger ledger) {
        this.ledger = ledger;
    }

    public synchronized TransferResult process(TransferRequest request) {
        TransferResult previous = processed.get(request.transferId());
        if (previous != null) {
            return previous;
        }
        TransferResult result = validate(request)
                .map(reason -> TransferResult.rejected(request, reason))
                .orElseGet(() -> {
                    ledger.move(request.fromAccount(), request.toAccount(), request.amountCents());
                    return TransferResult.completed(request);
                });
        processed.put(request.transferId(), result);
        return result;
    }

    private Optional<RejectionReason> validate(TransferRequest r) {
        if (r.amountCents() <= 0) {
            return Optional.of(RejectionReason.INVALID_AMOUNT);
        }
        if (r.fromAccount().equals(r.toAccount())) {
            return Optional.of(RejectionReason.SAME_ACCOUNT);
        }
        Optional<Account> from = ledger.find(r.fromAccount());
        if (from.isEmpty()) {
            return Optional.of(RejectionReason.UNKNOWN_SOURCE_ACCOUNT);
        }
        Optional<Account> to = ledger.find(r.toAccount());
        if (to.isEmpty()) {
            return Optional.of(RejectionReason.UNKNOWN_DESTINATION_ACCOUNT);
        }
        if (!from.get().currency().equals(r.currency()) || !to.get().currency().equals(r.currency())) {
            return Optional.of(RejectionReason.CURRENCY_MISMATCH);
        }
        if (from.get().balanceCents() < r.amountCents()) {
            return Optional.of(RejectionReason.INSUFFICIENT_FUNDS);
        }
        return Optional.empty();
    }
}
