-- Outgoing webhooks (ADR-0091): hooks as metadata, the delivery queue and log, and the journal position the
-- dispatcher has fanned out. Additive: no existing row changes. Back up first, as for every migration
-- (deploy/install.sh does it before migrating a non-empty database).

CREATE TABLE webhooks (
  id                   bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Stable key (KEY_RE); stays taken after the hook is deleted, so journal events keep naming one hook.
  key                  text        NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  name                 text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description          text        NOT NULL DEFAULT '',
  url                  text        NOT NULL CHECK (length(url) BETWEEN 1 AND 2000),
  -- The service user whose read access shapes every payload; a deleted user leaves the hook disabled (run_as).
  run_as               bigint      REFERENCES users (id) ON DELETE SET NULL,
  -- { types, ops, fields, filter, projects, include_record }, checked against the service user's schema when saved.
  definition           jsonb       NOT NULL,
  enabled              boolean     NOT NULL DEFAULT true,
  disabled_reason      text        CHECK (disabled_reason IN ('manual', 'failing', 'gone', 'backlog', 'run_as')),
  -- AES-256-GCM (iv, tag, ciphertext) under a key derived from SESSION_SECRET; never journaled or returned.
  secret               bytea       NOT NULL,
  -- The secret before the last rotation, still signed with until previous_until (receivers switch meanwhile).
  previous_secret      bytea,
  previous_until       timestamptz,
  -- The journal position when the hook was created: earlier events are never sent to it.
  created_seq          bigint      NOT NULL,
  failing_since        timestamptz,
  consecutive_failures integer     NOT NULL DEFAULT 0,
  version              integer     NOT NULL DEFAULT 1,
  created_by           bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           bigint      REFERENCES users (id) ON DELETE SET NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz,
  CHECK (enabled OR disabled_reason IS NOT NULL)
);
CREATE INDEX webhooks_live ON webhooks (id) WHERE deleted_at IS NULL;

-- One row per event and hook: the queue (pending rows), the order (seq per record) and the log (pruned after 14 days).
CREATE TABLE webhook_deliveries (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  hook_id         bigint      NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  -- The journal event; null for a test send (op 'ping').
  seq             bigint,
  entity_type     text,
  entity_id       bigint,
  op              text        NOT NULL,
  state           text        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed', 'expired', 'skipped', 'cancelled')),
  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  -- The last 10 attempts: [{ at, ms, status?, error?, body? }].
  log             jsonb       NOT NULL DEFAULT '[]',
  -- The last request body sent (already stripped for the service user).
  request         text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- The same event to the same hook is one delivery (the dispatcher re-reading a batch after a crash adds nothing).
CREATE UNIQUE INDEX webhook_deliveries_event ON webhook_deliveries (hook_id, seq) WHERE seq IS NOT NULL;
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (hook_id, next_attempt_at) WHERE state = 'pending';
CREATE INDEX webhook_deliveries_record ON webhook_deliveries (hook_id, entity_type, entity_id, seq) WHERE state = 'pending';
CREATE INDEX webhook_deliveries_log ON webhook_deliveries (hook_id, created_at DESC);
CREATE INDEX webhook_deliveries_age ON webhook_deliveries (created_at);

-- The journal position the dispatcher has fanned out, locked while a batch runs (as rollup_cursor, ADR-0058). It starts
-- at the current position: changes made before the migration are never sent.
CREATE TABLE webhook_cursor (seq bigint NOT NULL);
INSERT INTO webhook_cursor (seq) SELECT seq FROM journal_counter;
