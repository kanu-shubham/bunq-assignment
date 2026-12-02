package com.example.platform.ledger;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;

/** Request and response types. Records are immutable and get equals/hashCode/toString for free. */
public final class Models {

    private Models() {
    }

    public record CreateAccountRequest(
            @NotBlank @Size(max = 200) String owner,
            @NotNull @Pattern(regexp = "[A-Z]{3}") String currency,
            @Min(0) Long initialBalanceCents) {
    }

    public record TransferRequest(
            @NotNull UUID fromAccount,
            @NotNull UUID toAccount,
            @NotNull @Min(1) @Max(10_000_000_000L) Long amountCents,
            @NotNull @Pattern(regexp = "[A-Z]{3}") String currency) {
    }

    public record Account(UUID id, String owner, String currency, long balanceCents, OffsetDateTime createdAt) {
    }

    public record Transfer(UUID id, UUID fromAccount, UUID toAccount, long amountCents, String currency,
                           String status, String reason, OffsetDateTime createdAt) {
    }

    public record TransferResult(Transfer transfer, boolean replayed) {
    }

    public record Entry(long id, UUID transferId, long amountCents, OffsetDateTime createdAt) {
    }

    public record EntryPage(List<Entry> items, String nextCursor) {
    }
}
