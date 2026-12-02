-- Target of the large-data import job (src/jobs/import-transactions.ts).
-- No foreign keys or extra indexes during bulk load: they would slow it down a lot.
create table imported_transactions (
  id           bigint primary key,
  account_id   text not null,
  counterparty text not null,
  amount_cents bigint not null,
  currency     char(3) not null,
  booked_at    timestamptz not null
);
