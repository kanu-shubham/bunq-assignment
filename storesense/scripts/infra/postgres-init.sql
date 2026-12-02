-- Runs once when the compose Postgres volume is created.
CREATE ROLE debezium LOGIN REPLICATION PASSWORD 'debezium';
GRANT USAGE ON SCHEMA public TO debezium;
ALTER DEFAULT PRIVILEGES FOR ROLE storesense IN SCHEMA public GRANT SELECT ON TABLES TO debezium;
CREATE DATABASE storesense_test OWNER storesense;
