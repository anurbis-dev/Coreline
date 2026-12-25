-- Client site flag (ADR-0098, amendment of 2026-12-25): a container is on the client review site when a stored checkbox
-- of the record is on (`client.sharing` names it per container type; `client_review` by default), not when a
-- client_shares row says so. This migration
--   1. adds the flag field (`client_review`, "Show on client site", a filterable checkbox column) to every configured
--      container type that does not have it yet, journaled as a schema event like any field added in the admin panel;
--   2. turns the flag on for every container that every client group of its own project shares now, journaled as an
--      ordinary record update by the account that shared it first, dated when it was first shared (source
--      "migration"). The flag shows a container to every client group of its project, so a container shared with only
--      some of them is NOT flagged (that would show it to another company): it leaves the client site, and a WARNING
--      names it so an administrator can tick the box, or move it to a project of its own;
--   3. writes the flag's key into a stored `client.sharing` setting that predates it, journaled as a settings change;
--   4. drops client_shares. Its history stays in the journal (`_client_group` events with shareAdded / shareRemoved).
-- Back up first, as for every migration (deploy/install.sh does it before migrating a non-empty database). Tested on
-- a populated database in clients/clients.test.ts.

DO $migration$
DECLARE
  setting   jsonb := (SELECT value FROM settings WHERE key = 'client.sharing');
  wanted    text[];
  t         text;
  tbl       text;
  flag      text;
  col       text;
  f         record;
  w         record;
  shares    int;
  ver       bigint;
  n         int;
  first_seq bigint;
  new_setting jsonb;
BEGIN
  -- The container types: those of the stored setting (else the default's playlist), and any type something is shared of.
  wanted := ARRAY(
    SELECT DISTINCT x FROM (
      SELECT jsonb_array_elements(setting -> 'containers') ->> 'type' AS x WHERE setting IS NOT NULL
      UNION ALL SELECT 'playlist' WHERE setting IS NULL
      UNION ALL SELECT DISTINCT entity_type FROM client_shares
    ) s WHERE x IS NOT NULL ORDER BY x
  );
  new_setting := setting;

  FOREACH t IN ARRAY wanted LOOP
    SELECT table_name INTO tbl FROM entity_types WHERE key = t AND deleted_at IS NULL AND project_scoped;
    CONTINUE WHEN tbl IS NULL;
    flag := coalesce((SELECT c ->> 'flag' FROM jsonb_array_elements(coalesce(setting -> 'containers', '[]')) c WHERE c ->> 'type' = t LIMIT 1), 'client_review');
    SELECT count(*) INTO shares FROM client_shares WHERE entity_type = t;
    SELECT * INTO f FROM fields WHERE entity_type = t AND key = flag;

    IF NOT FOUND THEN
      col := 'f_' || flag;
      EXECUTE format('ALTER TABLE %I ADD COLUMN %I boolean', tbl, col);
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (project_id, %I) WHERE deleted_at IS NULL', left(tbl || '_' || col, 63), tbl, col);
      INSERT INTO fields (entity_type, key, label, type, settings, required, filterable, storage, column_name, position, description, project_default)
      VALUES (t, flag, 'Show on client site', 'checkbox', '{}', false, true, 'column', col,
              (SELECT count(*) FROM fields WHERE entity_type = t),
              'On: the record and what it lists are on the client review site for the client groups of its project.', true);
      UPDATE meta_version SET version = version + 1 RETURNING version INTO ver;
      INSERT INTO schema_type_versions (entity_type, version) VALUES (t, ver) ON CONFLICT (entity_type) DO UPDATE SET version = EXCLUDED.version;
      UPDATE journal_counter SET seq = seq + 1 RETURNING seq INTO first_seq;
      INSERT INTO events (seq, tx_seq, actor_id, entity_type, entity_id, op, project_id, changes, source)
      VALUES (first_seq, first_seq, NULL, '_schema', ver, 'schema', NULL,
              jsonb_build_object('field', jsonb_build_array(NULL, jsonb_build_object('entityType', t, 'key', flag, 'label', 'Show on client site', 'type', 'checkbox', 'filterable', true, 'settings', '{}'::jsonb)), 'types', jsonb_build_array(t)),
              'migration');
      PERFORM pg_notify('events', first_seq::text);
      SELECT * INTO f FROM fields WHERE entity_type = t AND key = flag;
    ELSIF f.type <> 'checkbox' OR f.deleted_at IS NOT NULL OR f.storage NOT IN ('json', 'column') THEN
      -- The key is taken by something else. Without shares nothing is lost: the setting reports the problem and an
      -- administrator names another flag. With shares, stop rather than take those playlists off the client site.
      IF shares > 0 THEN
        RAISE EXCEPTION '%.% exists and is not a live stored checkbox; rename it, then migrate again (% client shares wait for it)', t, flag, shares;
      END IF;
      CONTINUE;
    END IF;

    -- Backfill: containers shared now by a group of their own project (live or in the Trash: a restore brings them back).
    -- Only a container that every group of its project shares: the flag must never show it to more clients than before.
    CREATE TEMP TABLE IF NOT EXISTS client_flag_backfill (entity_id bigint, project_id bigint, actor_id bigint, shared_at timestamptz, was jsonb, everyone boolean) ON COMMIT DROP;
    TRUNCATE client_flag_backfill;
    EXECUTE format(
      $q$INSERT INTO client_flag_backfill (entity_id, project_id, actor_id, shared_at, was, everyone)
         SELECT r.id, r.project_id,
                (SELECT s2.shared_by FROM client_shares s2 JOIN client_groups g2 ON g2.id = s2.group_id
                 WHERE s2.entity_type = $1 AND s2.entity_id = r.id AND g2.project_id = r.project_id ORDER BY s2.shared_at, s2.group_id LIMIT 1),
                (SELECT min(s3.shared_at) FROM client_shares s3 JOIN client_groups g3 ON g3.id = s3.group_id
                 WHERE s3.entity_type = $1 AND s3.entity_id = r.id AND g3.project_id = r.project_id),
                %s,
                (SELECT count(*) FROM client_groups g4 WHERE g4.project_id = r.project_id)
                  = (SELECT count(DISTINCT s4.group_id) FROM client_shares s4 JOIN client_groups g5 ON g5.id = s4.group_id
                     WHERE s4.entity_type = $1 AND s4.entity_id = r.id AND g5.project_id = r.project_id)
         FROM %I r
         WHERE EXISTS (SELECT 1 FROM client_shares s JOIN client_groups g ON g.id = s.group_id WHERE s.entity_type = $1 AND s.entity_id = r.id AND g.project_id = r.project_id)
           AND %s IS DISTINCT FROM true
         ORDER BY r.id$q$,
      CASE WHEN f.storage = 'column' THEN format('to_jsonb(r.%I)', f.column_name) ELSE format('r.data -> %L', flag) END,
      tbl,
      CASE WHEN f.storage = 'column' THEN format('r.%I', f.column_name) ELSE format('(r.data -> %L = ''true''::jsonb)', flag) END
    ) USING t;
    FOR w IN SELECT entity_id, project_id FROM client_flag_backfill WHERE NOT everyone ORDER BY entity_id LOOP
      RAISE WARNING 'client site: % % (project %) was shared with only some of its project''s client groups; it is no longer on the client site. Tick its flag to show it to every group of the project.', t, w.entity_id, w.project_id;
    END LOOP;
    DELETE FROM client_flag_backfill WHERE NOT everyone;
    SELECT count(*) INTO n FROM client_flag_backfill;
    CONTINUE WHEN n = 0;

    IF f.storage = 'column' THEN
      EXECUTE format('UPDATE %I r SET %I = true, version = version + 1, updated_at = now() FROM client_flag_backfill b WHERE r.id = b.entity_id', tbl, f.column_name);
    ELSE
      EXECUTE format('UPDATE %I r SET data = data || jsonb_build_object(%L, true), version = version + 1, updated_at = now() FROM client_flag_backfill b WHERE r.id = b.entity_id', tbl, flag);
    END IF;
    -- One event per record, as a studio user's edit would write, in one transaction (tx_seq the first seq). Dated when
    -- the container was first shared: the client site's "shared on" reads the event that turned the flag on.
    UPDATE journal_counter SET seq = seq + n RETURNING seq - n + 1 INTO first_seq;
    INSERT INTO events (seq, tx_seq, created_at, actor_id, entity_type, entity_id, op, project_id, changes, source)
    SELECT first_seq + row_number() OVER (ORDER BY entity_id) - 1, first_seq, shared_at, actor_id, t, entity_id, 'update', project_id,
           jsonb_build_object(flag, jsonb_build_array(coalesce(was, 'false'::jsonb), true)), 'migration'
    FROM client_flag_backfill;
    PERFORM pg_notify('events', (first_seq + n - 1)::text);
  END LOOP;

  -- A stored setting from before names no flag: write the default key into each container entry, journaled.
  IF setting IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(setting -> 'containers') c WHERE NOT c ? 'flag') THEN
    new_setting := jsonb_set(setting, '{containers}', (
      SELECT coalesce(jsonb_agg(CASE WHEN c ? 'flag' THEN c ELSE c || '{"flag": "client_review"}' END ORDER BY i), '[]')
      FROM jsonb_array_elements(setting -> 'containers') WITH ORDINALITY AS x(c, i)
    ));
    UPDATE settings SET value = new_setting, updated_at = now() WHERE key = 'client.sharing';
    UPDATE journal_counter SET seq = seq + 1 RETURNING seq INTO first_seq;
    INSERT INTO events (seq, tx_seq, actor_id, entity_type, entity_id, op, project_id, changes, source)
    VALUES (first_seq, first_seq, NULL, '_settings', 0, 'update', NULL, jsonb_build_object('client.sharing', jsonb_build_array(setting, new_setting)), 'migration');
    PERFORM pg_notify('events', first_seq::text);
  END IF;
END
$migration$;

DROP TABLE client_shares;

UPDATE permissions_version SET version = version + 1;
