-- List field indexes without a pending list (ADR-0080). Every GIN index with jsonb_path_ops on an entity table (the
-- indexes of promoted multi link, tags and multi choice fields, ADR-0001) gets fastupdate = off. New indexes are created
-- so by `indexDdl`.
-- Back up before running on real data (deploy/install.sh does).
-- Locks: changing fastupdate takes an ACCESS EXCLUSIVE lock on the index, held until this migration commits, and every
-- query on the table waits for it. So the pending entries are merged first, under the ordinary locks of
-- gin_clean_pending_list (reads and writes go on; at most one pending list, 4 MB by default, per index), and the option
-- is set last: catalog-only changes that commit at once. Entries written between the two steps are merged by the next
-- vacuum. A lock that cannot be had within 10 s (a long transaction on the table) fails the migration, which runs again
-- on the next start, instead of queueing every read behind it.

SET LOCAL lock_timeout = '10s';

CREATE TEMP TABLE list_indexes ON COMMIT DROP AS
  SELECT i.indexrelid::regclass AS ix
  FROM pg_index i
  JOIN pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_am am ON am.oid = ic.relam
  JOIN pg_opclass oc ON oc.oid = i.indclass[0]
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE am.amname = 'gin' AND oc.opcname = 'jsonb_path_ops' AND n.nspname = current_schema()
    AND t.relname IN (SELECT table_name FROM entity_types)
  ORDER BY t.relname, ic.relname;

SELECT gin_clean_pending_list(ix) FROM list_indexes;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT ix FROM list_indexes LOOP
    EXECUTE format('ALTER INDEX %s SET (fastupdate = off)', r.ix);
  END LOOP;
END $$;
