package com.example.platform.ledger;

import com.example.platform.ledger.Models.TransferRequest;
import com.example.platform.ledger.Models.TransferResult;
import com.example.platform.spring.ApiException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Runs against a real Postgres (platform_java_test). Proves correctness under concurrency. */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:postgresql://localhost:5432/platform_java_test?currentSchema=ledger",
        "spring.datasource.hikari.maximum-pool-size=30",
        "spring.datasource.hikari.connection-timeout=10000"})
class LedgerServiceIT {

    @Autowired LedgerService ledger;
    @Autowired JdbcTemplate jdbc;

    @BeforeEach
    void clean() {
        jdbc.execute("truncate outbox, ledger_entries, transfers, accounts restart identity cascade");
    }

    private UUID eur(String owner, long cents) {
        return ledger.createAccount(owner, "EUR", cents).id();
    }

    private static <T> List<T> concurrently(List<Callable<T>> tasks) throws Exception {
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            List<T> out = new ArrayList<>();
            for (Future<T> f : exec.invokeAll(tasks)) out.add(f.get());
            return out;
        }
    }

    @Test
    void threeHundredConcurrentTransfersConserveMoneyAndNeverGoNegative() throws Exception {
        List<UUID> ids = List.of(eur("a", 10_000), eur("b", 10_000), eur("c", 10_000), eur("d", 10_000), eur("e", 10_000));
        Random rnd = new Random(42);
        List<Callable<TransferResult>> tasks = new ArrayList<>();
        for (int i = 0; i < 300; i++) {
            UUID from = ids.get(rnd.nextInt(5));
            UUID to = ids.get((ids.indexOf(from) + 1 + rnd.nextInt(4)) % 5);
            long amount = 1 + rnd.nextInt(3000);
            tasks.add(() -> ledger.transfer(UUID.randomUUID().toString(), new TransferRequest(from, to, amount, "EUR")));
        }
        List<TransferResult> results = concurrently(tasks);

        long completed = results.stream().filter(r -> r.transfer().status().equals("COMPLETED")).count();
        assertThat(completed).isGreaterThan(100);
        assertThat(jdbc.queryForObject("select sum(balance_cents) from accounts", Long.class)).isEqualTo(50_000L);
        assertThat(jdbc.queryForObject("select count(*) from accounts where balance_cents < 0", Long.class)).isZero();
        for (Map<String, Object> row : jdbc.queryForList("""
                select a.balance_cents, coalesce(sum(e.amount_cents), 0) as entries
                from accounts a left join ledger_entries e on e.account_id = a.id group by a.id""")) {
            assertThat(((Number) row.get("balance_cents")).longValue()).as("initial + entries = balance")
                    .isEqualTo(10_000 + ((Number) row.get("entries")).longValue());
        }
        assertThat(jdbc.queryForObject("select count(*) from ledger_entries", Long.class)).isEqualTo(completed * 2);
        assertThat(jdbc.queryForObject("select count(*) from outbox", Long.class)).isEqualTo(300L);
    }

    @Test
    void twentyConcurrentDuplicatesMoveMoneyExactlyOnce() throws Exception {
        UUID a = eur("a", 10_000);
        UUID b = eur("b", 0);
        var req = new TransferRequest(a, b, 1_000L, "EUR");
        List<Callable<TransferResult>> tasks = new ArrayList<>();
        for (int i = 0; i < 20; i++) tasks.add(() -> ledger.transfer("same-key-123", req));
        List<TransferResult> results = concurrently(tasks);

        assertThat(new HashSet<>(results.stream().map(r -> r.transfer().id()).toList())).hasSize(1);
        assertThat(results.stream().filter(r -> !r.replayed()).count()).as("exactly one did the work").isEqualTo(1);
        assertThat(ledger.getAccount(a).balanceCents()).isEqualTo(9_000);
        assertThat(jdbc.queryForObject("select count(*) from transfers", Long.class)).isEqualTo(1L);
    }

    @Test
    void sameKeyDifferentBodyIsAConflict() {
        UUID a = eur("a", 10_000);
        UUID b = eur("b", 0);
        ledger.transfer("key-abc-123", new TransferRequest(a, b, 100L, "EUR"));
        assertThatThrownBy(() -> ledger.transfer("key-abc-123", new TransferRequest(a, b, 999L, "EUR")))
                .isInstanceOf(ApiException.class).extracting("status").isEqualTo(409);
    }

    @Test
    void oppositeDirectionTransfersDoNotDeadlock() throws Exception {
        UUID a = eur("a", 100_000);
        UUID b = eur("b", 100_000);
        List<Callable<TransferResult>> tasks = new ArrayList<>();
        for (int i = 0; i < 200; i++) {
            var req = i % 2 == 0 ? new TransferRequest(a, b, 10L, "EUR") : new TransferRequest(b, a, 10L, "EUR");
            tasks.add(() -> ledger.transfer(UUID.randomUUID().toString(), req));
        }
        assertThat(concurrently(tasks)).allMatch(r -> r.transfer().status().equals("COMPLETED"));
        assertThat(ledger.getAccount(a).balanceCents()).isEqualTo(100_000);
    }

    @Test
    void rejectionsAreStoredReplayedAndChangeNothing() {
        UUID a = eur("a", 500);
        UUID b = eur("b", 0);
        UUID usd = ledger.createAccount("u", "USD", 0).id();
        var poor = ledger.transfer("key-poor-1", new TransferRequest(a, b, 501L, "EUR"));
        assertThat(poor.transfer().reason()).isEqualTo("INSUFFICIENT_FUNDS");
        assertThat(ledger.transfer("key-fx-1", new TransferRequest(a, usd, 1L, "EUR")).transfer().reason()).isEqualTo("CURRENCY_MISMATCH");
        assertThat(ledger.transfer("key-poor-1", new TransferRequest(a, b, 501L, "EUR")).replayed()).isTrue();
        assertThat(ledger.getAccount(a).balanceCents()).isEqualTo(500);
    }

    @Test
    void unknownAccountIs404AndLeavesNothingBehind() {
        UUID a = eur("a", 500);
        assertThatThrownBy(() -> ledger.transfer("key-404-1", new TransferRequest(a, UUID.randomUUID(), 1L, "EUR")))
                .isInstanceOf(ApiException.class).extracting("status").isEqualTo(404);
        assertThat(jdbc.queryForObject("select count(*) from transfers", Long.class)).isZero();
    }

    @Test
    void keysetPaginationVisitsEveryEntryOnceNewestFirst() {
        UUID a = eur("a", 100_000);
        UUID b = eur("b", 0);
        for (int i = 0; i < 25; i++) ledger.transfer(UUID.randomUUID().toString(), new TransferRequest(a, b, (long) i + 1, "EUR"));
        List<Long> seen = new ArrayList<>();
        String cursor = null;
        int pages = 0;
        do {
            var page = ledger.listEntries(a, 10, cursor);
            page.items().forEach(e -> seen.add(e.id()));
            cursor = page.nextCursor();
            pages++;
        } while (cursor != null);
        assertThat(pages).isEqualTo(3);
        assertThat(seen).hasSize(25).doesNotHaveDuplicates().isSortedAccordingTo((x, y) -> Long.compare(y, x));
    }
}
