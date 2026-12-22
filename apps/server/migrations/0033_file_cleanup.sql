-- Files a permanent delete may have left without any reference (ADR-0078). Written in the purge's own transaction, so
-- a crash before the cleanup job is sent loses nothing; the worker checks each file under a lock and removes it only
-- when no record, review still or Deck release references it. Additive; no backup step needed beyond the usual.
CREATE TABLE file_cleanup (
  file_id   bigint      PRIMARY KEY,
  queued_at timestamptz NOT NULL DEFAULT now()
);
