-- The CHECK is the last line of defence: even a bug cannot make a balance negative.
create table accounts (
  id            uuid primary key,
  owner         text not null,
  currency      char(3) not null,
  balance_cents bigint not null check (balance_cents >= 0),
  created_at    timestamptz not null default now()
);

-- One row per transfer request. The UNIQUE idempotency key makes retries safe:
-- the database itself refuses a second row for the same key.
create table transfers (
  id              uuid primary key,
  idempotency_key text not null,
  request_hash    text not null,
  from_account    uuid not null references accounts(id),
  to_account      uuid not null references accounts(id),
  amount_cents    bigint not null check (amount_cents > 0),
  currency        char(3) not null,
  status          text not null check (status in ('COMPLETED', 'REJECTED')),
  reason          text,
  created_at      timestamptz not null default now(),
  constraint transfers_idempotency_key_key unique (idempotency_key)
);

-- Double-entry: each completed transfer writes a debit (negative) and a credit (positive)
-- that sum to zero. Entries are append-only and explain every balance.
create table ledger_entries (
  id           bigserial primary key,
  transfer_id  uuid not null references transfers(id),
  account_id   uuid not null references accounts(id),
  amount_cents bigint not null,
  created_at   timestamptz not null default now()
);
create index ledger_entries_account_id_idx on ledger_entries (account_id, id desc);

-- Transactional outbox: events commit WITH the money movement; the relay publishes them.
create table outbox (
  id           bigserial primary key,
  topic        text not null,
  event_key    text not null,
  payload      jsonb not null,
  created_at   timestamptz not null default now(),
  published_at timestamptz
);
create index outbox_unpublished_idx on outbox (id) where published_at is null;

-- Wake the relay immediately on insert instead of waiting for its next poll.
create function notify_outbox() returns trigger language plpgsql as $$
begin
  perform pg_notify('outbox', new.id::text);
  return new;
end $$;
create trigger outbox_notify after insert on outbox for each row execute function notify_outbox();
