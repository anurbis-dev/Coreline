# ADR-0061: Pictures update live: own-field thumbnails and processed files

- Status: accepted
- Date: 2026-12-08

## Context

A picture uploaded into a record's thumbnail (a person's photo, for example) did not show for other viewers until they reloaded the page, and sometimes not for the uploader either. Linked columns (ADR-0020), the thumbnail among them (ADR-0028), are not carried by deltas. Clients refetch them on a `columns_stale` notice. There were two gaps:

1. The hub sent `columns_stale` only for views whose columns depend on other types (`columnTypes` not empty). A thumbnail read only from the record's own field depends on no other type, so changing that field sent no notice. Types without configured sources (person, step, project) use their own `thumbnail` field.
2. A picture can also change with no record changing. A file that browsers cannot show (TIFF, EXR, HEIC) or one over 10 MB has no picture until the media worker makes its previews, and that sent no signal at all.

## Options considered

1. Put linked columns into deltas: costly. Every change would compute every column for every subscriber, and pictures carry per-reader signed URLs.
2. Clients poll records whose file is still processing: adds requests and latency, and clients cannot tell which records those are.
3. Use the existing notice for both cases: send `columns_stale` for the view's own changed rows whenever the view has linked columns. When the worker finishes a file, it sends `pg_notify('files', id)`. The hub finds the records that hold the file and sends the notice those records' changes would send.

## Decision

Option 3. The protocol is unchanged: `columns_stale` is sent in more cases, with the same shape, throttling (ADR-0048) and visibility rules. Own-row ids are only the view's rows, and types are only the view's column types.

The hub matches a processed file to records with one query per entity type that has file or image fields (`field->>'id' = ANY(...)`), batching files that arrive while a pass runs. The worker notifies when a file's processing ends (see the amendment below).

Amendment (2026-12-08): while previews are being made, people see that work is in progress. A file that is still processing and has no picture yet gives `{ file, processing: true }` in the thumbnail column. Clients show a moving bar labelled "Processing…" there, and a filling bar with a percentage while the upload itself runs. Because the mark depends on the file's status, the worker announces every end of processing, not just a successful preview: ready with previews, ready without any (not an image or video, or too large to process), and failed. Otherwise the mark would stay on screen forever.

## Consequences

- An upload shows at once for everyone viewing the record, and a non-browser image appears when its preview is ready, without a reload.
- Views with linked columns now get a notice for every change to their own rows. The client refetches columns only for those rows, at most once a second per view.
- Each processed file costs one sequential scan per type with file fields (there is no index on file references). That is fine at studio scale, where previews are made seconds apart. If bulk imports make it measurable, add expression indexes or a file-reference table.
