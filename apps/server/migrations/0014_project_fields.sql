-- Per-project field switches (ADR-0031): a field of a project-scoped type can be left out of projects that do not
-- use it. Only a defaulted column and a new table: existing fields stay used in every project.

ALTER TABLE fields
  -- used in projects that have not switched the field themselves
  ADD COLUMN project_default boolean NOT NULL DEFAULT true;

CREATE TABLE project_fields (
  project_id  bigint  NOT NULL,
  entity_type text    NOT NULL,
  field       text    NOT NULL,
  enabled     boolean NOT NULL,
  PRIMARY KEY (project_id, entity_type, field),
  FOREIGN KEY (entity_type, field) REFERENCES fields (entity_type, key)
);
