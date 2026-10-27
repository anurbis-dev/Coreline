-- Background jobs that move an existing field between JSONB and a real column (ADR-0001, ADR-0008).
CREATE TABLE field_jobs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text        NOT NULL,
  field_key   text        NOT NULL,
  action      text        NOT NULL CHECK (action IN ('promote', 'demote')),
  state       text        NOT NULL DEFAULT 'copying' CHECK (state IN ('copying', 'switching', 'cleanup', 'done', 'failed')),
  -- Journal position when the job started: rows changed after it are re-copied at the switch.
  start_seq   bigint      NOT NULL,
  -- Highest entity id already copied (copying) or cleaned (cleanup).
  last_id     bigint      NOT NULL DEFAULT 0,
  max_id      bigint      NOT NULL,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (entity_type, field_key) REFERENCES fields (entity_type, key)
);
-- At most one unfinished job per field.
CREATE UNIQUE INDEX field_jobs_active ON field_jobs (entity_type, field_key) WHERE state NOT IN ('done', 'failed');
