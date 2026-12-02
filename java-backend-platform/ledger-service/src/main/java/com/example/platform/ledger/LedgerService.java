package com.example.platform.ledger;

import com.example.platform.common.events.EventEnvelope;
import com.example.platform.common.events.Topics;
import com.example.platform.common.events.TransferEvent;
import com.example.platform.common.util.Cursor;
import com.example.platform.ledger.Models.Account;
import com.example.platform.ledger.Models.Entry;
import com.example.platform.ledger.Models.EntryPage;
import com.example.platform.ledger.Models.Transfer;
import com.example.platform.ledger.Models.TransferRequest;
import com.example.platform.ledger.Models.TransferResult;
import com.example.platform.spring.ApiException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;

/**
 * All money rules live here. A transfer is ONE database transaction:
 * <ol>
 *   <li>idempotency lookup: a retried request returns the stored result</li>
 *   <li>lock both accounts IN ID ORDER (prevents deadlocks)</li>
 *   <li>validate inside the lock (the balance can't change between check and debit)</li>
 *   <li>double-entry rows + balance updates</li>
 *   <li>event into the outbox (published to Kafka later by the relay)</li>
 * </ol>
 * A concurrent duplicate hits the unique index and gets the winner's result.
 */
@Service
public class LedgerService {

    private static final String TRANSFER_COLUMNS = """
            id, from_account, to_account, amount_cents, currency, status, reason, created_at, request_hash""";

    private record StoredTransfer(Transfer transfer, String requestHash) {
    }

    private static final RowMapper<StoredTransfer> TRANSFER_ROW = (rs, n) -> new StoredTransfer(new Transfer(
            rs.getObject("id", UUID.class), rs.getObject("from_account", UUID.class), rs.getObject("to_account", UUID.class),
            rs.getLong("amount_cents"), rs.getString("currency"), rs.getString("status"), rs.getString("reason"),
            rs.getObject("created_at", OffsetDateTime.class)), rs.getString("request_hash"));

    private static final RowMapper<Account> ACCOUNT_ROW = (rs, n) -> new Account(rs.getObject("id", UUID.class),
            rs.getString("owner"), rs.getString("currency"), rs.getLong("balance_cents"), rs.getObject("created_at", OffsetDateTime.class));

    private final JdbcTemplate jdbc;
    private final Transactions tx;
    private final ObjectMapper json;

    public LedgerService(JdbcTemplate jdbc, Transactions tx, ObjectMapper json) {
        this.jdbc = jdbc;
        this.tx = tx;
        this.json = json;
    }

    public Account createAccount(String owner, String currency, long initialBalanceCents) {
        return jdbc.queryForObject("""
                insert into accounts (id, owner, currency, balance_cents) values (?, ?, ?, ?)
                returning id, owner, currency, balance_cents, created_at""",
                ACCOUNT_ROW, UUID.randomUUID(), owner, currency, initialBalanceCents);
    }

    public Account getAccount(UUID id) {
        return jdbc.query("select id, owner, currency, balance_cents, created_at from accounts where id = ?", ACCOUNT_ROW, id)
                .stream().findFirst().orElseThrow(() -> ApiException.notFound("Account"));
    }

    public TransferResult transfer(String idempotencyKey, TransferRequest req) {
        if (req.fromAccount().equals(req.toAccount())) throw ApiException.badRequest("fromAccount and toAccount must differ");
        String hash = hash(req);
        try {
            return tx.inTransaction(() -> {
                StoredTransfer existing = findByKey(idempotencyKey);
                if (existing != null) return new TransferResult(checkReplay(existing, hash), true);

                // Lock both rows in a fixed order. A→B and B→A each locking "their" source
                // first would wait on each other forever: a deadlock.
                record Locked(UUID id, String currency, long balance) {
                }
                List<Locked> rows = jdbc.query(
                        "select id, currency, balance_cents from accounts where id = any(?) order by id for update",
                        (rs, n) -> new Locked(rs.getObject("id", UUID.class), rs.getString("currency"), rs.getLong("balance_cents")),
                        (Object) new UUID[]{req.fromAccount(), req.toAccount()});
                Locked from = rows.stream().filter(r -> r.id().equals(req.fromAccount())).findFirst()
                        .orElseThrow(() -> ApiException.notFound("Source account"));
                Locked to = rows.stream().filter(r -> r.id().equals(req.toAccount())).findFirst()
                        .orElseThrow(() -> ApiException.notFound("Destination account"));

                String status = "COMPLETED";
                String reason = null;
                if (!from.currency().equals(req.currency()) || !to.currency().equals(req.currency())) {
                    status = "REJECTED";
                    reason = "CURRENCY_MISMATCH";
                } else if (from.balance() < req.amountCents()) {
                    status = "REJECTED";
                    reason = "INSUFFICIENT_FUNDS";
                }

                UUID id = UUID.randomUUID();
                StoredTransfer inserted = jdbc.queryForObject("""
                        insert into transfers (id, idempotency_key, request_hash, from_account, to_account, amount_cents, currency, status, reason)
                        values (?, ?, ?, ?, ?, ?, ?, ?, ?) returning""" + " " + TRANSFER_COLUMNS, // text blocks strip trailing spaces!
                        TRANSFER_ROW, id, idempotencyKey, hash, req.fromAccount(), req.toAccount(), req.amountCents(),
                        req.currency(), status, reason);

                if (status.equals("COMPLETED")) {
                    jdbc.update("insert into ledger_entries (transfer_id, account_id, amount_cents) values (?, ?, ?), (?, ?, ?)",
                            id, req.fromAccount(), -req.amountCents(), id, req.toAccount(), req.amountCents());
                    jdbc.update("update accounts set balance_cents = balance_cents - ? where id = ?", req.amountCents(), req.fromAccount());
                    jdbc.update("update accounts set balance_cents = balance_cents + ? where id = ?", req.amountCents(), req.toAccount());
                }

                var event = new EventEnvelope<>(UUID.randomUUID().toString(),
                        status.equals("COMPLETED") ? "transfer.completed" : "transfer.rejected", Instant.now().toString(),
                        new TransferEvent(id.toString(), req.fromAccount().toString(), req.toAccount().toString(),
                                req.amountCents(), req.currency(), status, reason));
                jdbc.update("insert into outbox (topic, event_key, payload) values (?, ?, ?::jsonb)",
                        Topics.TRANSFERS, req.fromAccount().toString(), toJson(event));

                return new TransferResult(inserted.transfer(), false);
            });
        } catch (DuplicateKeyException e) {
            // A concurrent request with the same key committed first; the unique index stopped us.
            StoredTransfer winner = findByKey(idempotencyKey);
            if (winner == null) throw e;
            return new TransferResult(checkReplay(winner, hash), true);
        }
    }

    public Transfer getTransfer(UUID id) {
        return jdbc.query("select " + TRANSFER_COLUMNS + " from transfers where id = ?", TRANSFER_ROW, id)
                .stream().findFirst().map(StoredTransfer::transfer).orElseThrow(() -> ApiException.notFound("Transfer"));
    }

    /** Keyset pagination, newest first. */
    public EntryPage listEntries(UUID accountId, int limit, String cursor) {
        getAccount(accountId);
        Long after = cursor == null ? null : Cursor.decode(cursor);
        List<Entry> rows = jdbc.query("""
                select id, transfer_id, amount_cents, created_at from ledger_entries
                where account_id = ? and (?::bigint is null or id < ?) order by id desc limit ?""",
                (rs, n) -> new Entry(rs.getLong("id"), rs.getObject("transfer_id", UUID.class), rs.getLong("amount_cents"),
                        rs.getObject("created_at", OffsetDateTime.class)),
                accountId, after, after, limit + 1);
        boolean more = rows.size() > limit;
        List<Entry> items = more ? rows.subList(0, limit) : rows;
        return new EntryPage(items, more ? Cursor.encode(items.getLast().id()) : null);
    }

    private StoredTransfer findByKey(String key) {
        return jdbc.query("select " + TRANSFER_COLUMNS + " from transfers where idempotency_key = ?", TRANSFER_ROW, key)
                .stream().findFirst().orElse(null);
    }

    /** The same key with a different body is a client bug: refuse instead of silently replaying. */
    private static Transfer checkReplay(StoredTransfer existing, String hash) {
        if (!existing.requestHash().equals(hash)) {
            throw ApiException.conflict("Idempotency-Key was already used with a different request");
        }
        return existing.transfer();
    }

    private static String hash(TransferRequest r) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(
                    (r.fromAccount() + "|" + r.toAccount() + "|" + r.amountCents() + "|" + r.currency()).getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(d);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private String toJson(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
    }
}
