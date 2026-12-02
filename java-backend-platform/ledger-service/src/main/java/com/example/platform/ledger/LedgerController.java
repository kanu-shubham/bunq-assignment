package com.example.platform.ledger;

import com.example.platform.ledger.Models.Account;
import com.example.platform.ledger.Models.CreateAccountRequest;
import com.example.platform.ledger.Models.EntryPage;
import com.example.platform.ledger.Models.Transfer;
import com.example.platform.ledger.Models.TransferRequest;
import com.example.platform.ledger.Models.TransferResult;
import com.example.platform.spring.ApiException;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.UUID;

/** HTTP only: validation and status codes. Business rules are in LedgerService. */
@RestController
@Validated
public class LedgerController {

    private final LedgerService ledger;

    public LedgerController(LedgerService ledger) {
        this.ledger = ledger;
    }

    @PostMapping("/accounts")
    public ResponseEntity<Account> createAccount(@Valid @RequestBody CreateAccountRequest req) {
        long initial = req.initialBalanceCents() == null ? 0 : req.initialBalanceCents();
        return ResponseEntity.status(201).body(ledger.createAccount(req.owner(), req.currency(), initial));
    }

    @GetMapping("/accounts/{id}")
    public Account getAccount(@PathVariable UUID id) {
        return ledger.getAccount(id);
    }

    @GetMapping("/accounts/{id}/entries")
    public EntryPage entries(@PathVariable UUID id,
                             @RequestParam(defaultValue = "20") @Min(1) @Max(100) int limit,
                             @RequestParam(required = false) String cursor) {
        return ledger.listEntries(id, limit, cursor);
    }

    @PostMapping("/transfers")
    public ResponseEntity<Transfer> transfer(@RequestHeader(value = "Idempotency-Key", required = false) String key,
                                             @Valid @RequestBody TransferRequest req) {
        if (key == null || key.length() < 8 || key.length() > 200) {
            throw ApiException.badRequest("Idempotency-Key header is required (8-200 characters)");
        }
        TransferResult result = ledger.transfer(key, req);
        int status = result.transfer().status().equals("REJECTED") ? 422 : result.replayed() ? 200 : 201;
        var response = ResponseEntity.status(status);
        if (result.replayed()) response.header("Idempotent-Replayed", "true");
        return response.body(result.transfer());
    }

    @GetMapping("/transfers/{id}")
    public Transfer getTransfer(@PathVariable UUID id) {
        return ledger.getTransfer(id);
    }
}
