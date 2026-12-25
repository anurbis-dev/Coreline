-- Client feedback (ADR-0099): which note records belong to a client thread. A note reaches a client only when it is
-- listed here and its audience field says "client"; the row says which client group's thread it is in (NULL: every
-- group the item is shared with) and which client account wrote it (NULL: the studio). Additive: a new table only.
-- Back up first, as for every migration (deploy/install.sh does it before migrating a non-empty database).

CREATE TABLE client_notes (
  note_type  text        NOT NULL,
  note_id    bigint      NOT NULL,
  item_type  text        NOT NULL,
  item_id    bigint      NOT NULL,
  -- No foreign key on purpose: a deleted group's id never comes back, so its thread stays closed to every client
  -- (SET NULL would open it to all of them, CASCADE would lose who wrote the studio's copy).
  group_id   bigint,
  author_id  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_type, note_id)
);
CREATE INDEX client_notes_item ON client_notes (item_type, item_id);
