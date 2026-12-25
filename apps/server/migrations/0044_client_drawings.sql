-- Client drawings (ADR-0099 amendment, slice 4b): where on the item's media a client thread note was drawn. NULL for a
-- note without a drawing; otherwise { field, t, fps, frame }: the item's file field, the time in seconds, the frame
-- rate the drawing was made at and the frame number (round(t * fps); 0 for a still picture). The picture itself is the
-- note's attachment file (a field of the note type, schema data). Additive: one nullable column.
-- Back up first, as for every migration (deploy/install.sh does it before migrating a non-empty database).

ALTER TABLE client_notes ADD COLUMN frame jsonb;

-- Pictures a client stored for a note through POST /api/client/items/:type/:id/pictures: who stored it, for which item,
-- and the note it went with once sent (NULL until then). A client note may attach only a picture of this client, for
-- this item, not yet used; the note's write claims it in the same transaction, so two notes never share a picture.
-- An unused picture stays an unattached file; if the file is ever deleted, its row goes with it.
CREATE TABLE client_pictures (
  file_id     bigint      PRIMARY KEY REFERENCES files (id) ON DELETE CASCADE,
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_type   text        NOT NULL,
  item_id     bigint      NOT NULL,
  note_type   text,
  note_id     bigint,
  created_at  timestamptz NOT NULL DEFAULT now()
);
