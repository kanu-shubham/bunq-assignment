-- Which events this consumer has handled. Inserted in the SAME transaction as the
-- side effect, so an event delivered twice is applied once.
create table processed_events (
  event_id     text primary key,
  processed_at timestamptz not null default now()
);

create table notifications (
  id         bigserial primary key,
  event_id   text not null,
  account_id uuid not null,
  message    text not null,
  created_at timestamptz not null default now()
);
create index notifications_account_idx on notifications (account_id, id desc);
