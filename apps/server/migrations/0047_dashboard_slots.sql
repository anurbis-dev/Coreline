-- Pins and default dashboards (ADR-0103 slice 3). Additive: one new table, nothing existing changes.

-- A pin puts a dashboard into a bar: a project's (project_id) or, with no project, the top bar (a studio dashboard)
-- or every project's bar (a dashboard of every project). A default is the dashboard a project opens on for a role
-- (role_id; null: everyone), in one project or in every project (project_id null).
CREATE TABLE dashboard_slots (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         text        NOT NULL CHECK (kind IN ('pin', 'default')),
  project_id   bigint,
  role_id      bigint      REFERENCES roles (id) ON DELETE CASCADE,
  dashboard_id bigint      NOT NULL REFERENCES dashboards (id) ON DELETE CASCADE,
  position     integer     NOT NULL DEFAULT 0,
  set_by       bigint      REFERENCES users (id) ON DELETE SET NULL,
  set_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'default' OR role_id IS NULL)
);
CREATE UNIQUE INDEX dashboard_slots_default ON dashboard_slots (coalesce(project_id, 0), coalesce(role_id, 0)) WHERE kind = 'default';
CREATE UNIQUE INDEX dashboard_slots_pin ON dashboard_slots (dashboard_id, coalesce(project_id, 0)) WHERE kind = 'pin';
CREATE INDEX dashboard_slots_place ON dashboard_slots (kind, project_id);
