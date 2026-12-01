package com.example.transfer.ledger;

import java.util.Optional;

/** Storage for account balances. */
public interface Ledger {

    Optional<Account> find(String accountId);

    void open(String accountId, String currency, long initialBalanceCents);

    /**
     * Moves {@code amountCents} from one account to another as a single atomic step.
     * Callers must validate first; this method only enforces invariants.
     */
    void move(String fromAccount, String toAccount, long amountCents);
}
