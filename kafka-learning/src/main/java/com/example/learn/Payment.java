package com.example.learn;

/** A payment event used from Level 5 on. Amount in cents to avoid rounding errors. */
public record Payment(String paymentId, String fromAccount, String toAccount, long amountCents, String currency) {
}
