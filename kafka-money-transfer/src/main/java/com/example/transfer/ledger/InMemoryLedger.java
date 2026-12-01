package com.example.transfer.ledger;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Thread-safe in-memory ledger. In production this would be a database table
 * updated in the same transaction as the processed-transfer record.
 */
public class InMemoryLedger implements Ledger {

    private final Map<String, Account> accounts = new ConcurrentHashMap<>();

    @Override
    public Optional<Account> find(String accountId) {
        return Optional.ofNullable(accounts.get(accountId));
    }

    @Override
    public void open(String accountId, String currency, long initialBalanceCents) {
        if (initialBalanceCents < 0) {
            throw new IllegalArgumentException("Initial balance cannot be negative");
        }
        if (accounts.putIfAbsent(accountId, new Account(accountId, currency, initialBalanceCents)) != null) {
            throw new IllegalStateException("Account already exists: " + accountId);
        }
    }

    @Override
    public synchronized void move(String fromAccount, String toAccount, long amountCents) {
        Account from = require(fromAccount);
        Account to = require(toAccount);
        if (from.balanceCents() < amountCents) {
            throw new IllegalStateException("Insufficient funds in " + fromAccount);
        }
        accounts.put(fromAccount, new Account(from.id(), from.currency(), from.balanceCents() - amountCents));
        accounts.put(toAccount, new Account(to.id(), to.currency(), Math.addExact(to.balanceCents(), amountCents)));
    }

    private Account require(String id) {
        Account a = accounts.get(id);
        if (a == null) {
            throw new IllegalArgumentException("Unknown account: " + id);
        }
        return a;
    }
}
