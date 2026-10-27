-- Core system tables (ADR-0007): metadata, journal, journal counter.

CREATE TABLE entity_types (
  key            text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label          text        NOT NULL,
  label_plural   text        NOT NULL,
  project_scoped boolean     NOT NULL DEFAULT true,
  table_name     text        NOT NULL UNIQUE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz
);

CREATE TABLE fields (
  entity_type text        NOT NULL REFERENCES entity_types (key),
  key         text        NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label       text        NOT NULL,
  type        text        NOT NULL,
  settings    jsonb       NOT NULL DEFAULT '{}',
  required    boolean     NOT NULL DEFAULT false,
  filterable  boolean     NOT NULL DEFAULT false,
  storage     text        NOT NULL DEFAULT 'json' CHECK (storage IN ('json', 'column')),
  column_name text,
  position    integer     NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  PRIMARY KEY (entity_type, key),
  CHECK ((storage = 'column') = (column_name IS NOT NULL))
);

CREATE TABLE status_lists (
  key   text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label text NOT NULL
);

CREATE TABLE statuses (
  list_key text    NOT NULL REFERENCES status_lists (key),
  key      text    NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label    text    NOT NULL,
  color    text    NOT NULL DEFAULT '#888888',
  position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (list_key, key)
);

-- Incremented by every metadata change so cached schemas can detect staleness.
CREATE TABLE meta_version (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  version  bigint  NOT NULL
);
INSERT INTO meta_version (version) VALUES (1);

-- One-row counter: updating it last in a write transaction makes commit order equal seq order.
CREATE TABLE journal_counter (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  seq      bigint  NOT NULL
);
INSERT INTO journal_counter (seq) VALUES (0);

CREATE TABLE events (
  seq         bigint PRIMARY KEY,
  tx_seq      bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  actor_id    bigint,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  op          text        NOT NULL CHECK (op IN ('create', 'update', 'delete', 'restore', 'schema')),
  project_id  bigint,
  changes     jsonb       NOT NULL
);
CREATE INDEX events_entity ON events (entity_type, entity_id, seq);

-- The journal is append-only.
CREATE FUNCTION events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'events are append-only';
END $$;
CREATE TRIGGER events_no_update BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION events_append_only();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON events FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
