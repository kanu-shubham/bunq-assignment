-- Raw telemetry, partitioned by day (declarative range partitioning).
-- Why partition: at 144M rows/day, deleting old data with DELETE is a huge,
-- slow, bloating operation; dropping yesterday's partition is instant.
-- Queries with a time filter only touch the relevant partitions (pruning).
CREATE TABLE telemetry (
  device_id      text NOT NULL,
  ts             timestamptz NOT NULL,
  event_id       text NOT NULL,
  store_id       text NOT NULL,
  temp_c         real,
  power_w        real,
  compressor_on  boolean,
  door_open      boolean,
  -- The partition key (ts) must be part of any unique constraint on a partitioned table.
  -- (device_id, ts, event_id) also gives an index for "one device, time range" queries.
  PRIMARY KEY (device_id, ts, event_id)
) PARTITION BY RANGE (ts);

-- Catches rows outside every daily partition (very late or clock-skewed data)
-- instead of failing the insert.
CREATE TABLE telemetry_default PARTITION OF telemetry DEFAULT;

-- 1-minute rollups: dashboards over days/weeks read this (1,440 rows per device
-- per day) instead of raw rows (43,200 per device per day at 2 s intervals).
CREATE TABLE telemetry_1m (
  device_id   text NOT NULL,
  bucket      timestamptz NOT NULL,
  store_id    text NOT NULL,
  n           integer NOT NULL,
  temp_sum    double precision NOT NULL DEFAULT 0,
  temp_n      integer NOT NULL DEFAULT 0,
  temp_min    real,
  temp_max    real,
  power_sum   double precision NOT NULL DEFAULT 0,
  power_n     integer NOT NULL DEFAULT 0,
  on_count    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, bucket)
);
CREATE INDEX telemetry_1m_store_bucket_idx ON telemetry_1m (store_id, bucket);
