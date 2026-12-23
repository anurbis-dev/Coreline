-- List field indexes without a pending list (ADR-0080). Every GIN index with jsonb_path_ops on an entity table (the
-- indexes of promoted multi link, tags and multi choice fields, ADR-0001) gets fastupdate = off, and the entries already
-- pending are merged into the index now: turning the option off does not merge them by itself. New indexes are
-- created so by `indexDdl`.
-- Back up before running on real data (deploy/install.sh does). Setting the option takes a SHARE UPDATE EXCLUSIVE lock
-- (reads and writes go on) and rewrites nothing; merging the pending list costs at most the list's size per index
-- (4 MB by default), a few seconds at worst.

DO $$
DECLARE ix regclass;
BEGIN
  FOR ix IN
    SELECT i.indexrelid::regclass
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_am am ON am.oid = ic.relam
    JOIN pg_opclass oc ON oc.oid = i.indclass[0]
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE am.amname = 'gin' AND oc.opcname = 'jsonb_path_ops' AND n.nspname = current_schema()
      AND t.relname IN (SELECT table_name FROM entity_types)
  LOOP
    EXECUTE format('ALTER INDEX %s SET (fastupdate = off)', ix);
    PERFORM gin_clean_pending_list(ix);
  END LOOP;
END $$;
