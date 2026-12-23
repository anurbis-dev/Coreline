-- Favourites and recent records (ADR-0090): per person, read through the query layer so hidden records are left out.

CREATE TABLE favourites (
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);

-- At most 50 rows per person: each write deletes the rows past the 50th.
CREATE TABLE recents (
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  opened_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);
CREATE INDEX recents_user_opened ON recents (user_id, opened_at DESC);
