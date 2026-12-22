-- Regenerating renditions (ADR-0072 amendment): a job per request, an item per file, so bulk progress can be shown
-- until the end. Additive: no existing table changes.
CREATE TABLE file_jobs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        text        NOT NULL DEFAULT 'regenerate' CHECK (kind IN ('regenerate')),
  -- what was asked: { files } | { records: { type, ids } } | { project } | { before }
  scope       jsonb       NOT NULL,
  project_id  bigint,
  created_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  total       integer     NOT NULL,
  finished_at timestamptz
);
CREATE INDEX file_jobs_open ON file_jobs (created_at) WHERE finished_at IS NULL;

CREATE TABLE file_job_items (
  job_id  bigint NOT NULL REFERENCES file_jobs (id) ON DELETE CASCADE,
  file_id bigint NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  -- queued: waiting or being processed (retries included); done; failed: after the last retry, see error
  state   text   NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'done', 'failed')),
  error   text,
  PRIMARY KEY (job_id, file_id)
);
CREATE INDEX file_job_items_queued ON file_job_items (file_id) WHERE state = 'queued';

-- Objects to remove later: renditions replaced by a regenerate stay readable until every signed link to them has
-- expired (a player may be reading one), then the worker removes them.
CREATE TABLE storage_trash (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  storage      text        NOT NULL,
  key          text        NOT NULL,
  remove_after timestamptz NOT NULL
);
CREATE INDEX storage_trash_due ON storage_trash (remove_after);
