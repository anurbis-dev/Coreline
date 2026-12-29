-- Names of built-in schema items per language (ADR-0122).
--   1. builtin_field_names: an administrator's label and translations of a system column (id, created_at,
--      updated_at, project) on one type. No row: the built-in names (packages/shared BUILTIN_NAMES).
--   2. Russian names for the items the server made in English, only where the label is still the built-in English one
--      and there is no Russian name yet: the project type, project.name, every "Thumbnail" image field and every
--      "Show on client site" checkbox. One journaled schema event lists every change; the metadata version and the
--      touched types' versions move so clients reload the schema. Re-running changes nothing.
-- Additive. Back up first, as for every migration (deploy/install.sh does it before migrating a non-empty database).
-- Tested on a populated database in meta/builtin-names.test.ts.

CREATE TABLE builtin_field_names (
  entity_type text        NOT NULL REFERENCES entity_types (key),
  key         text        NOT NULL CHECK (key IN ('id', 'created_at', 'updated_at', 'project')),
  label       text        NOT NULL,
  names       jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(names) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, key)
);

DO $migration$
DECLARE
  changed jsonb := '[]'::jsonb;
  touched text[] := '{}';
  r record;
  ver bigint;
  first_seq bigint;
BEGIN
  -- The project type: singular and plural.
  FOR r IN SELECT key, names, plural_names, label, label_plural FROM entity_types
           WHERE key = 'project' AND ((label = 'Project' AND NOT names ? 'ru') OR (label_plural = 'Projects' AND NOT plural_names ? 'ru')) LOOP
    UPDATE entity_types SET
      names = CASE WHEN label = 'Project' AND NOT names ? 'ru' THEN names || '{"ru": "Проект"}' ELSE names END,
      plural_names = CASE WHEN label_plural = 'Projects' AND NOT plural_names ? 'ru' THEN plural_names || '{"ru": "Проекты"}' ELSE plural_names END,
      updated_at = now()
    WHERE key = r.key;
    changed := changed || jsonb_build_array(jsonb_build_object(
      'entityType', r.key,
      'names', jsonb_build_array(r.names, (SELECT names FROM entity_types WHERE key = r.key)),
      'pluralNames', jsonb_build_array(r.plural_names, (SELECT plural_names FROM entity_types WHERE key = r.key))));
    touched := touched || r.key;
  END LOOP;

  -- Fields the server made: project.name, thumbnails, client-site flags.
  FOR r IN SELECT entity_type, key, names,
                  CASE WHEN entity_type = 'project' AND key = 'name' THEN 'Название'
                       WHEN type = 'image' AND label = 'Thumbnail' THEN 'Превью'
                       ELSE 'Показывать на сайте клиента' END AS ru
           FROM fields
           WHERE deleted_at IS NULL AND NOT names ? 'ru'
             AND ((entity_type = 'project' AND key = 'name' AND label = 'Name')
               OR (type = 'image' AND label = 'Thumbnail')
               OR (type = 'checkbox' AND label = 'Show on client site'))
           ORDER BY entity_type, key LOOP
    UPDATE fields SET names = names || jsonb_build_object('ru', r.ru), updated_at = now() WHERE entity_type = r.entity_type AND key = r.key;
    changed := changed || jsonb_build_array(jsonb_build_object(
      'entityType', r.entity_type, 'key', r.key, 'names', jsonb_build_array(r.names, r.names || jsonb_build_object('ru', r.ru))));
    touched := touched || r.entity_type;
  END LOOP;

  IF jsonb_array_length(changed) > 0 THEN
    UPDATE meta_version SET version = version + 1 RETURNING version INTO ver;
    INSERT INTO schema_type_versions (entity_type, version)
      SELECT DISTINCT t, ver FROM unnest(touched) t
      ON CONFLICT (entity_type) DO UPDATE SET version = EXCLUDED.version;
    UPDATE journal_counter SET seq = seq + 1 RETURNING seq INTO first_seq;
    INSERT INTO events (seq, tx_seq, actor_id, entity_type, entity_id, op, project_id, changes, source)
    VALUES (first_seq, first_seq, NULL, '_schema', ver, 'schema', NULL,
            jsonb_build_object('builtinNames', changed, 'types', (SELECT jsonb_agg(DISTINCT t) FROM unnest(touched) t)), 'migration');
    PERFORM pg_notify('events', first_seq::text);
  END IF;
END
$migration$;
