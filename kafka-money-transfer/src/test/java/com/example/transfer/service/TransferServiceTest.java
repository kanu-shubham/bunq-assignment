package com.example.transfer.service;

import com.example.transfer.ledger.InMemoryLedger;
import com.example.transfer.model.RejectionReason;
import com.example.transfer.model.TransferRequest;
import com.example.transfer.model.TransferResult;
import com.example.transfer.model.TransferStatus;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;

class TransferServiceTest {

    private InMemoryLedger ledger;
    private TransferService service;

    @BeforeEach
    void setUp() {
        ledger = new InMemoryLedger();
        ledger.open("alice", "EUR", 10_000);
        ledger.open("bob", "EUR", 5_000);
        ledger.open("dollar", "USD", 5_000);
        service = new TransferService(ledger);
    }

    private static TransferRequest req(String id, String from, String to, long cents) {
        return new TransferRequest(id, from, to, cents, "EUR", Instant.now());
    }

    private long balance(String id) {
        return ledger.find(id).orElseThrow().balanceCents();
    }

    @Test
    void completesValidTransfer() {
        TransferResult result = service.process(req("t1", "alice", "bob", 2_500));

        assertEquals(TransferStatus.COMPLETED, result.status());
        assertNull(result.reason());
        assertEquals(7_500, balance("alice"));
        assertEquals(7_500, balance("bob"));
    }

    @Test
    void allowsSpendingExactBalance() {
        assertEquals(TransferStatus.COMPLETED, service.process(req("t1", "bob", "alice", 5_000)).status());
        assertEquals(0, balance("bob"));
    }

    @Test
    void rejectsInsufficientFunds() {
        assertRejected(req("t1", "bob", "alice", 5_001), RejectionReason.INSUFFICIENT_FUNDS);
    }

    @Test
    void rejectsNonPositiveAmount() {
        assertRejected(req("t1", "alice", "bob", 0), RejectionReason.INVALID_AMOUNT);
        assertRejected(req("t2", "alice", "bob", -1), RejectionReason.INVALID_AMOUNT);
    }

    @Test
    void rejectsSameAccount() {
        assertRejected(req("t1", "alice", "alice", 100), RejectionReason.SAME_ACCOUNT);
    }

    @Test
    void rejectsUnknownAccounts() {
        assertRejected(req("t1", "nobody", "bob", 100), RejectionReason.UNKNOWN_SOURCE_ACCOUNT);
        assertRejected(req("t2", "alice", "nobody", 100), RejectionReason.UNKNOWN_DESTINATION_ACCOUNT);
    }

    @Test
    void rejectsCurrencyMismatch() {
        assertRejected(req("t1", "alice", "dollar", 100), RejectionReason.CURRENCY_MISMATCH);
    }

    @Test
    void duplicateTransferIdMovesMoneyOnceAndReturnsSameResult() {
        TransferResult first = service.process(req("t1", "alice", "bob", 1_000));
        TransferResult replay = service.process(req("t1", "alice", "bob", 1_000));

        assertSame(first, replay);
        assertEquals(9_000, balance("alice"));
        assertEquals(6_000, balance("bob"));
    }

    @Test
    void concurrentTransfersNeverOverdrawAndConserveMoney() throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(8);
        List<Future<TransferResult>> futures = new ArrayList<>();
        for (int i = 0; i < 200; i++) {
            String id = "t" + i;
            futures.add(pool.submit(() -> service.process(req(id, "alice", "bob", 100))));
            futures.add(pool.submit(() -> service.process(req(id + "-back", "bob", "alice", 30))));
        }
        for (Future<TransferResult> f : futures) {
            f.get();
        }
        pool.shutdown();

        assertEquals(15_000, balance("alice") + balance("bob"), "money must be conserved");
        assertEquals(true, balance("alice") >= 0 && balance("bob") >= 0, "no account may go negative");
    }

    private void assertRejected(TransferRequest r, RejectionReason expected) {
        long alice = balance("alice");
        long bob = balance("bob");
        TransferResult result = service.process(r);
        assertEquals(TransferStatus.REJECTED, result.status());
        assertEquals(expected, result.reason());
        assertEquals(alice, balance("alice"), "rejected transfer must not change balances");
        assertEquals(bob, balance("bob"), "rejected transfer must not change balances");
    }
}
