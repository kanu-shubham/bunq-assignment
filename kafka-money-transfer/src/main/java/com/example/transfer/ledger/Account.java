package com.example.transfer.ledger;

/** Immutable snapshot of an account. */
public record Account(String id, String currency, long balanceCents) {
}
