package com.example.transfer.model;

public enum RejectionReason {
    INVALID_AMOUNT,
    SAME_ACCOUNT,
    UNKNOWN_SOURCE_ACCOUNT,
    UNKNOWN_DESTINATION_ACCOUNT,
    CURRENCY_MISMATCH,
    INSUFFICIENT_FUNDS
}
