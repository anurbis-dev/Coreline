-- Pipeline configuration (ADR-0016): path roots, keys, templates. One document per scope, kept as versions.

CREATE TABLE pipeline_configs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- null: the studio configuration; otherwise a project's override of it
  project_id bigint,
  doc        jsonb       NOT NULL,
  created_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pipeline_configs_scope ON pipeline_configs ((coalesce(project_id, 0)), id DESC);
