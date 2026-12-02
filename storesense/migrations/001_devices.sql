-- Asset registry: the source of truth for device settings.
-- Debezium streams every change to this table into the compacted device.registry topic.
CREATE TABLE devices (
  device_id   text PRIMARY KEY,
  store_id    text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('FREEZER', 'FRIDGE', 'HVAC', 'METER')),
  model       text NOT NULL,
  firmware    text NOT NULL,
  max_temp_c  double precision,                 -- null = no temperature rule (meters)
  version     integer NOT NULL DEFAULT 1,       -- optimistic concurrency (If-Match / ETag)
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_store_idx ON devices (store_id);

-- CDC needs the OLD row in update/delete events, and a publication naming the table.
ALTER TABLE devices REPLICA IDENTITY FULL;
CREATE PUBLICATION storesense_pub FOR TABLE devices;
