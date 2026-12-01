-- Review notes mirrored into note records (ADR-0042): which record mirrors which review note or reply.
-- reply_id is '' for the note itself. Links are never removed: a deleted note keeps its link, so a revived review
-- note restores the same record.

CREATE TABLE review_note_links (
  review_id bigint NOT NULL REFERENCES reviews (id),
  row_id    text   NOT NULL,
  reply_id  text   NOT NULL DEFAULT '',
  note_type text   NOT NULL,
  note_id   bigint NOT NULL,
  PRIMARY KEY (review_id, row_id, reply_id),
  UNIQUE (note_type, note_id)
);
