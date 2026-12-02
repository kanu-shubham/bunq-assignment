package com.example.platform.common.events;

public final class Topics {
    public static final String TRANSFERS = "payments.transfers";
    public static final String TRANSFERS_DLQ = "payments.transfers.dlq";
    public static final String RISK_ALERTS = "payments.risk-alerts";

    private Topics() {
    }
}
