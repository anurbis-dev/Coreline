-- Schema management (ADR-0019): type attributes, field attributes, per-project entity types.

ALTER TABLE entity_types
  ADD COLUMN description     text NOT NULL DEFAULT '',
  -- base types: cannot be retired or disabled in a project
  ADD COLUMN core            boolean NOT NULL DEFAULT false,
  -- enabled in projects that have not switched it themselves
  ADD COLUMN project_default boolean NOT NULL DEFAULT true,
  -- included in global search
  ADD COLUMN searchable      boolean NOT NULL DEFAULT true,
  -- the field that names a record in search results and pickers; null: name, code, or the first text field
  ADD COLUMN display_field   text;

ALTER TABLE fields
  ADD COLUMN description text NOT NULL DEFAULT '',
  ADD COLUMN is_unique   boolean NOT NULL DEFAULT false;

ALTER TABLE statuses
  ADD COLUMN hidden boolean NOT NULL DEFAULT false;

UPDATE entity_types SET core = true WHERE key = 'project';

CREATE TABLE project_entity_types (
  project_id  bigint  NOT NULL,
  entity_type text    NOT NULL REFERENCES entity_types (key),
  enabled     boolean NOT NULL,
  PRIMARY KEY (project_id, entity_type)
);
