-- Accounts hold the current balance. The CHECK is the last line of defence:
-- even a bug in the code cannot make a balance negative.
create table accounts (
  id            uuid primary key,
  owner         text not null,
  currency      char(3) not null,
  balance_cents bigint not null check (balance_cents >= 0),
  created_at    timestamptz not null default now()
);

-- One row per transfer request, completed or rejected.
-- idempotency_key UNIQUE is what makes retries safe: the database itself refuses a second row.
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

-- Double-entry bookkeeping: every completed transfer writes one debit (negative)
-- and one credit (positive). The entries of a transfer always sum to zero, and an
-- account's entries explain its balance. Entries are never updated or deleted.
create table ledger_entries (
  id           bigserial primary key,
  transfer_id  uuid not null references transfers(id),
  account_id   uuid not null references accounts(id),
  amount_cents bigint not null,
  created_at   timestamptz not null default now()
);
create index ledger_entries_account_id_idx on ledger_entries (account_id, id desc);

-- Transactional outbox: events are written in the SAME transaction as the business
-- change, then published to Kafka by the outbox relay. No "saved but never announced".
create table outbox (
  id           bigserial primary key,
  topic        text not null,
  key          text not null,
  payload      jsonb not null,
  created_at   timestamptz not null default now(),
  published_at timestamptz
);
create index outbox_unpublished_idx on outbox (id) where published_at is null;

-- Wake the relay immediately instead of waiting for its next poll (lower latency).
create function notify_outbox() returns trigger language plpgsql as $$
begin
  perform pg_notify('outbox', new.id::text);
  return new;
end $$;
create trigger outbox_notify after insert on outbox for each row execute function notify_outbox();

-- Consumers record which events they handled, in the same transaction as their
-- side effect: an event delivered twice is applied once.
create table processed_events (
  consumer     text not null,
  event_id     text not null,
  processed_at timestamptz not null default now(),
  primary key (consumer, event_id)
);

create table notifications (
  id         bigserial primary key,
  event_id   text not null,
  account_id uuid not null,
  message    text not null,
  created_at timestamptz not null default now()
);
