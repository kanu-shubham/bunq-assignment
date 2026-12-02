package com.example.platform.common.events;

/** Data of transfer.completed and transfer.rejected events. Amount in cents. */
public record TransferEvent(String transferId, String fromAccount, String toAccount, long amountCents,
                            String currency, String status, String reason) {
}
