-- Commands sent to devices. idempotency_key makes POST /api/commands safe to retry:
-- the same key returns the same command instead of creating a second one.
CREATE TABLE commands (
  command_id       uuid PRIMARY KEY,
  idempotency_key  text UNIQUE,
  request_hash     text NOT NULL,     -- same key + different body = client bug -> 422
  device_id        text NOT NULL REFERENCES devices(device_id),
  store_id         text NOT NULL,
  type             text NOT NULL,
  value            double precision,
  issued_at        timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'PENDING',  -- PENDING -> SENT -> APPLIED | EXPIRED | REJECTED
  ack_at           timestamptz,
  trace_id         text
);
CREATE INDEX commands_device_idx ON commands (device_id, issued_at DESC);

-- Transactional outbox: written in the SAME transaction as the command row, so
-- "command saved" and "event will be published" are atomic. A relay publishes
-- rows to Kafka and marks them. No dual write.
CREATE TABLE outbox (
  id            bigserial PRIMARY KEY,
  topic         text NOT NULL,
  message_key   text NOT NULL,
  payload       jsonb NOT NULL,
  headers       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz
);
-- Partial index: the relay only ever scans unpublished rows, so this stays tiny
-- even when the table holds millions of published ones.
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Wake the relay immediately on insert (LISTEN/NOTIFY) instead of waiting for its next poll.
CREATE FUNCTION outbox_notify() RETURNS trigger AS $$
BEGIN PERFORM pg_notify('outbox', ''); RETURN NULL; END $$ LANGUAGE plpgsql;
CREATE TRIGGER outbox_notify AFTER INSERT ON outbox FOR EACH STATEMENT EXECUTE FUNCTION outbox_notify();
