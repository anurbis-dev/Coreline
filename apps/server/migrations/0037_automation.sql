-- Built-in automation rules (ADR-0087): rules as metadata, the rule behind each event they write, and a run log.
-- Additive: no existing row changes. Back up first, as for every migration (deploy/install.sh does).

CREATE TABLE automation_rules (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Stable key (KEY_RE); stays taken after the rule is deleted, so journal events keep naming one rule.
  key         text        NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text        NOT NULL DEFAULT '',
  -- The subject type: the rule's condition and "self" are about records of this type.
  entity_type text        NOT NULL,
  enabled     boolean     NOT NULL DEFAULT true,
  -- Run order: lower first, then id.
  position    integer     NOT NULL DEFAULT 0,
  -- { projects, triggers, condition, actions }, checked against the schema when saved.
  definition  jsonb       NOT NULL,
  version     integer     NOT NULL DEFAULT 1,
  created_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
CREATE INDEX automation_rules_live ON automation_rules (position, id) WHERE deleted_at IS NULL;

-- The rule whose action wrote the event (source = 'automation'); null for every other event. A nullable column without
-- a default does not rewrite the table.
ALTER TABLE events ADD COLUMN rule_id bigint;

-- What rules did: insert-only (no row every writer updates), pruned after 30 days by the server.
CREATE TABLE automation_runs (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rule_id      bigint      NOT NULL REFERENCES automation_rules (id) ON DELETE CASCADE,
  -- The journal transaction the rule's changes are in; null for an error (its changes were rolled back).
  tx_seq       bigint,
  at           timestamptz NOT NULL DEFAULT now(),
  subject_type text        NOT NULL,
  subject_id   bigint      NOT NULL,
  -- 1 for a rule triggered by the write itself, 2 for one triggered by another rule's changes, and so on.
  round        integer     NOT NULL,
  outcome      text        NOT NULL CHECK (outcome IN ('changed', 'error')),
  changes      integer     NOT NULL DEFAULT 0,
  actor_id     bigint      REFERENCES users (id) ON DELETE SET NULL,
  message      text        NOT NULL DEFAULT ''
);
CREATE INDEX automation_runs_rule ON automation_runs (rule_id, id DESC);
CREATE INDEX automation_runs_at ON automation_runs (at);
