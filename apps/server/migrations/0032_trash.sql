-- Trash (ADR-0076): who moved a record to the Trash, and which record took it along (a shot's tasks go with the shot).
-- Every entity table, retired types included, gets the two columns and a partial index for the Trash list. Additive:
-- live reads keep their own partial indexes (WHERE deleted_at IS NULL). A record already deleted gets its last writer
-- as the one who deleted it (a deleted record cannot be edited, so the delete was the last write).
-- Back up before running on real data (deploy/install.sh does); ALTER TABLE ... ADD COLUMN without a default is
-- instant, the backfill touches only deleted rows, and the index build reads each table once.

DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT table_name FROM entity_types LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS deleted_by bigint, ADD COLUMN IF NOT EXISTS deleted_via text', t);
    EXECUTE format('UPDATE %I SET deleted_by = updated_by WHERE deleted_at IS NOT NULL AND deleted_by IS NULL', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL', 'trash_' || t, t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (deleted_via) WHERE deleted_via IS NOT NULL', 'trash_via_' || t, t);
  END LOOP;
END $$;

-- A permanent delete is journaled as its own operation (ADR-0076); past events stay as they are.
ALTER TABLE events DROP CONSTRAINT events_op_check;
ALTER TABLE events ADD CONSTRAINT events_op_check CHECK (op IN ('create', 'update', 'delete', 'restore', 'schema', 'purge'));
