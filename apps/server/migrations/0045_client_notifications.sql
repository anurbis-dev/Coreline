-- Client notifications (ADR-0100): per client account, "versions added to a list you see" and "the studio replied",
-- written by a journal follower from its own cursor. Additive: two new tables, nothing existing changes. Back up first,
-- as for every migration (deploy/install.sh does it before migrating a non-empty database). The cursor starts at the
-- current journal position: changes made before the migration notify nobody.

CREATE TABLE client_notifications (
  id             bigserial   PRIMARY KEY,
  user_id        bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind           text        NOT NULL CHECK (kind IN ('items_added', 'studio_reply')),
  -- What the notice groups by: the container for items_added, the item for studio_reply.
  target_type    text        NOT NULL,
  target_id      bigint      NOT NULL,
  -- The container the notice opens (the item's list for a reply).
  container_type text        NOT NULL,
  container_id   bigint      NOT NULL,
  -- The items added, or the reply notes; their number is what the notice counts.
  ids            bigint[]    NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  read_at        timestamptz
);
CREATE INDEX client_notifications_user ON client_notifications (user_id, updated_at DESC);
-- One unread notice per reader, kind and target: later events merge into it.
CREATE UNIQUE INDEX client_notifications_open ON client_notifications (user_id, kind, target_type, target_id) WHERE read_at IS NULL;

CREATE TABLE client_notify_cursor (seq bigint NOT NULL);
INSERT INTO client_notify_cursor (seq) SELECT seq FROM journal_counter;
