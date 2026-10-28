-- Saved views (ADR-0021): grid settings per entity type, personal or shared; and an index for project activity.

CREATE TABLE saved_views (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text        NOT NULL,
  -- null: shown in every project (and outside projects)
  project_id  bigint,
  owner_id    bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  shared      boolean     NOT NULL DEFAULT false,
  name        text        NOT NULL,
  definition  jsonb       NOT NULL,
  version     integer     NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX saved_views_lookup ON saved_views (entity_type, project_id);
CREATE INDEX saved_views_owner ON saved_views (owner_id);

CREATE INDEX events_project_seq ON events (project_id, seq DESC);
