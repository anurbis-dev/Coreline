-- Files, resumable uploads, and media renditions (ADR-0013).

CREATE TABLE files (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  storage     text        NOT NULL,
  key         text        NOT NULL,
  name        text        NOT NULL,
  size        bigint      NOT NULL,
  mime        text        NOT NULL,
  sha256      text        NOT NULL,
  -- processing: renditions are being made; ready: done (or nothing to make); failed: see error
  status      text        NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
  kind        text        CHECK (kind IN ('video', 'image', 'other')),
  width       integer,
  height      integer,
  duration    double precision,
  fps         double precision,
  error       text,
  uploaded_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (storage, key)
);

CREATE TABLE uploads (
  id          uuid PRIMARY KEY,
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name        text        NOT NULL,
  size        bigint      NOT NULL CHECK (size >= 0),
  mime        text        NOT NULL,
  storage     text        NOT NULL,
  key         text        NOT NULL,
  received    bigint      NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE TABLE renditions (
  file_id bigint  NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  kind    text    NOT NULL,
  key     text    NOT NULL,
  mime    text    NOT NULL,
  size    bigint  NOT NULL,
  width   integer,
  height  integer,
  extra   jsonb   NOT NULL DEFAULT '{}',
  PRIMARY KEY (file_id, kind)
);
