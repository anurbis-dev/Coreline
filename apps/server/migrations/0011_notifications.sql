-- Notifications (ADR-0023): studio rules, personal follows and mutes, and the notifications a journal follower writes.

CREATE TABLE notification_rules (
  key         text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label       text        NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('link_added', 'mention', 'watch_field')),
  entity_type text        NOT NULL,
  field       text        NOT NULL,
  -- watch_field: link fields of the same record whose people are told; values: only when the new value is one of these.
  notify      text[]      NOT NULL DEFAULT '{}',
  "values"    jsonb,
  enabled     boolean     NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE follows (
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  -- Journal position when the follow started: only later changes are announced.
  since_seq   bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);
CREATE INDEX follows_record ON follows (entity_type, entity_id);

CREATE TABLE notification_mutes (
  user_id  bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  rule_key text   NOT NULL,
  PRIMARY KEY (user_id, rule_key)
);

-- One row per user and journal event; the event itself holds the changes.
CREATE TABLE notifications (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  seq         bigint      NOT NULL,
  reasons     text[]      NOT NULL,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  project_id  bigint,
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz,
  UNIQUE (user_id, seq)
);
CREATE INDEX notifications_user ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread ON notifications (user_id) WHERE read_at IS NULL;

-- How far the notifier has read the journal. It starts at the current position: history is not announced.
CREATE TABLE notifier_cursor (seq bigint NOT NULL);
INSERT INTO notifier_cursor (seq) SELECT seq FROM journal_counter;
