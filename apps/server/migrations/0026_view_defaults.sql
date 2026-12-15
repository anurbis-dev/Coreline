-- Default views per project and role (ADR-0065). Additive: nothing existing changes.

-- Abilities a role grants besides record rules; known ones are listed in code (ROLE_ABILITIES).
ALTER TABLE roles ADD COLUMN abilities text[] NOT NULL DEFAULT '{}';

-- One slot per entity type, project (null: studio-wide) and role (null: everyone), pointing to a shared view.
CREATE TABLE view_defaults (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text        NOT NULL,
  project_id  bigint,
  role_id     bigint      REFERENCES roles (id) ON DELETE CASCADE,
  view_id     bigint      NOT NULL REFERENCES saved_views (id) ON DELETE CASCADE,
  set_by      bigint      REFERENCES users (id) ON DELETE SET NULL,
  set_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX view_defaults_slot ON view_defaults (entity_type, coalesce(project_id, 0), coalesce(role_id, 0));
CREATE INDEX view_defaults_view ON view_defaults (view_id);
