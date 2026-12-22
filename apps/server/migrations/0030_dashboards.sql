-- Dashboards (ADR-0074): pages of widgets per project, every project, or the studio; personal, shared, or shared
-- with roles. Additive: nothing existing changes (the overview stays the `ui.overview` setting).

CREATE TABLE dashboards (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope       text        NOT NULL CHECK (scope IN ('project', 'studio')),
  -- scope 'project': one project, or null for every project; always null for scope 'studio'
  project_id  bigint,
  owner_id    bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  visibility  text        NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared', 'roles')),
  name        text        NOT NULL,
  definition  jsonb       NOT NULL,
  version     integer     NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (scope = 'project' OR project_id IS NULL)
);
CREATE INDEX dashboards_lookup ON dashboards (scope, project_id);
CREATE INDEX dashboards_owner ON dashboards (owner_id);

CREATE TABLE dashboard_roles (
  dashboard_id bigint NOT NULL REFERENCES dashboards (id) ON DELETE CASCADE,
  role_id      bigint NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  PRIMARY KEY (dashboard_id, role_id)
);
CREATE INDEX dashboard_roles_role ON dashboard_roles (role_id);
