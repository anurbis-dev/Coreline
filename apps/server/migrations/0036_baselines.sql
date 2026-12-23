-- Gantt baselines (ADR-0082): a saved copy of a project's plan, each dated task's start and end at one moment, with
-- the last journal seq committed when it was read. Additive: nothing existing changes. Back up first, as for every
-- migration (deploy/install.sh does).

CREATE TABLE baselines (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The task type (tasks.model.type) and its date fields when taken; the model may name others later.
  entity_type text        NOT NULL,
  -- Null when the task type is not project-scoped.
  project_id  bigint,
  name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  start_field text        NOT NULL,
  start_type  text        NOT NULL CHECK (start_type IN ('date', 'datetime')),
  end_field   text        NOT NULL,
  end_type    text        NOT NULL CHECK (end_type IN ('date', 'datetime')),
  -- Entries stored when taken (trash purges remove entries later without changing it).
  tasks       integer     NOT NULL,
  -- Every journal event up to this seq is in the baseline, none after.
  seq         bigint      NOT NULL,
  created_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX baselines_lookup ON baselines (entity_type, project_id, id);

CREATE TABLE baseline_tasks (
  baseline_id bigint NOT NULL REFERENCES baselines (id) ON DELETE CASCADE,
  task_id     bigint NOT NULL,
  -- As the API gives values: YYYY-MM-DD for dates, an ISO instant in UTC for date-times.
  start_value text,
  end_value   text,
  PRIMARY KEY (baseline_id, task_id)
);
-- A purged task's entries go from every baseline of its type, whichever project it was in when each was taken
-- (ADR-0081, ADR-0082).
CREATE INDEX baseline_tasks_task ON baseline_tasks (task_id);
