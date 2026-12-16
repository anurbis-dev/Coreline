-- Record page and create form layouts per project and role (ADR-0069). Additive: nothing existing changes.

-- One layout per entity type, kind, project (null: studio-wide) and role (null: everyone).
CREATE TABLE record_layouts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text        NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('page', 'form')),
  project_id  bigint,
  role_id     bigint      REFERENCES roles (id) ON DELETE CASCADE,
  layout      jsonb       NOT NULL,
  set_by      bigint      REFERENCES users (id) ON DELETE SET NULL,
  set_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX record_layouts_slot ON record_layouts (entity_type, kind, coalesce(project_id, 0), coalesce(role_id, 0));
