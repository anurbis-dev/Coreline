-- Money (ADR-0088): rates with history by effective date, and the cost follower's cursor. Additive: nothing existing
-- changes. Back up first, as for every migration (deploy/install.sh does; locally start-coreline.cmd backs up with
-- tools/dev/backup-local.ps1).

CREATE TABLE rates (
  id             bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The record the rate belongs to: a person, a department, a step, any record a rate path reaches.
  subject_type   text          NOT NULL,
  subject_id     bigint        NOT NULL,
  -- The rate holds from this date until the subject's next rate.
  effective_from date          NOT NULL,
  unit           text          NOT NULL CHECK (unit IN ('hour', 'day')),
  -- In the currency of the money model's cost field; never negative.
  cost           numeric(18,4) NOT NULL CHECK (cost >= 0),
  bill           numeric(18,4)          CHECK (bill >= 0),
  note           text          NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  updated_by     bigint        REFERENCES users (id) ON DELETE SET NULL,
  created_at     timestamptz   NOT NULL DEFAULT now(),
  updated_at     timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id, effective_from)
);

-- The cost follower's position in the journal, and what it last could not do. It starts at the current position:
-- logs older than the migration get their costs from `coreline rates recompute`.
CREATE TABLE money_cursor (
  seq        bigint      NOT NULL,
  -- Why costing is off or what was last skipped, for `GET /api/money/status`; null when all is well.
  problem    text,
  run_at     timestamptz
);
INSERT INTO money_cursor (seq) SELECT seq FROM journal_counter;

-- Logs waiting for a recompute that a rate change or `coreline rates recompute` asked for: the follower takes them in
-- batches, so a large retroactive change never runs as one transaction. Kept by log id; a log asked twice is one row.
CREATE TABLE money_pending (
  log_id     bigint      PRIMARY KEY,
  queued_at  timestamptz NOT NULL DEFAULT now()
);
