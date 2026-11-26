-- Review layer (ADR-0037): Sight's FORMAT.md v1 rows, stored as they are, per file field of a record.
-- New tables only; nothing existing changes.

-- One review per file field of a record; created on its first write. Its id is the journal entity id of review
-- events, and the row a write locks.
CREATE TABLE reviews (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_type text        NOT NULL,
  record_id   bigint      NOT NULL,
  field       text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (record_type, record_id, field)
);

CREATE TABLE review_rows (
  review_id   bigint           NOT NULL REFERENCES reviews (id),
  -- 16 lower-case hex chars, made by the client (FORMAT.md "Ids"); never changed once stored
  id          text             NOT NULL CHECK (id ~ '^[0-9a-f]{16}$'),
  kind        text             NOT NULL,
  shape_kind  text,
  x           double precision,
  y           double precision,
  w           double precision,
  h           double precision,
  rotation    double precision NOT NULL DEFAULT 0,
  z_index     integer          NOT NULL DEFAULT 0,
  color       text,
  locked      smallint         NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  data        jsonb            NOT NULL,
  -- stamps: integer milliseconds since the Unix epoch, as the clients write them
  created_at  bigint           NOT NULL,
  updated_at  bigint           NOT NULL,
  -- set on a tombstone (a deleted row is kept, so an older copy cannot bring it back)
  deleted_at  bigint,
  -- journal seq of the write that last changed the row: realtime deltas and catch-up read rows after a seq
  seq         bigint           NOT NULL,
  PRIMARY KEY (review_id, id)
);
CREATE INDEX review_rows_seq ON review_rows (review_id, seq);

-- Pictures of a review (notes' screenshots, reference images): shot id → an ordinary file. Never re-pointed.
CREATE TABLE review_shots (
  review_id   bigint      NOT NULL REFERENCES reviews (id),
  shot_id     text        NOT NULL CHECK (shot_id ~ '^[0-9a-f]{16}$'),
  file_id     bigint      NOT NULL REFERENCES files (id),
  created_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  seq         bigint      NOT NULL,
  PRIMARY KEY (review_id, shot_id)
);
CREATE INDEX review_shots_seq ON review_shots (review_id, seq);
-- "Delete originals" (ADR-0015) skips files used as shots: exports write their JPEG / PNG bytes.
CREATE INDEX review_shots_file ON review_shots (file_id);
