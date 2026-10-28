# ADR-0028: Thumbnails on every entity type

- Status: accepted
- Date: 2026-10-28

## Context

The owner's backlog (note "Thumbnail field"): every entity needs a picture, and where it comes from must be configurable: an image uploaded straight onto the record, or one taken from other records, mostly versions, which carry the media.

ShotGrid gives every entity an `image` field and copies a new version's thumbnail onto its shot and task when the version is created. The copy goes stale when the version is deleted or hidden, it shows a picture of a version the reader may not see, and the behaviour is fixed in code.

We already have `image` and `file` fields (ADR-0013, ADR-0019), media renditions made by the worker (`thumb` for images, `poster` for videos), and permission-aware columns computed at read time from linked records (ADR-0020).

## Options considered

1. **Copy on write** (ShotGrid): a version's picture is written into the shot's field. Cheap to read, but it adds hidden writes and journal events, goes stale on deletes, and ignores the reader's permissions.
2. **A thumbnail column computed at read time** from an ordered list of sources set on the entity type. It reuses linked columns, so it is permission-aware, always current, and costs nothing on writes.

## Decision

Option 2.

### Sources, set per entity type

`entity_types.thumbnail` holds an ordered list of sources (data, edited in the admin panel and with `cuetrack schema update-type --thumbnail`). For each record, the first source that gives a picture wins:

- `{ "field": "thumbnail" }`: an `image` or `file` field of the record itself (uploaded straight onto it);
- `{ "link": "entity" }`: the thumbnail the record behind a single link shows, from that type's own sources (a task shows whatever its shot shows, including the shot's latest version). Links are followed two deep at most (task → shot → sequence), which also stops cycles;
- `{ "path": "entity.thumbnail" }`: an `image` or `file` field up single links, written like a filter path (only that field, not the linked record's sources);
- `{ "latest": { "type": "version", "via": "entity", "field": "media", "filter"?, "sort"? } }`: the field of the latest record linking to this one, as the `latest` summary of ADR-0020 (default: newest first), with an optional filter (only approved versions, for example).

When the list is not set (null), the type uses its field `thumbnail` if it has one, otherwise its first `image` field. An empty list turns thumbnails off for the type.

The list is checked when it is saved (fields exist and are `image` or `file`, links point at the type). Later schema changes do not break it: a source that no longer resolves is skipped. A source the reader may not see is skipped for that reader, so a picture never shows what the reader could not open.

### Every type has a thumbnail field

A new entity type gets an `image` field `thumbnail` unless the request says otherwise (`thumbnailField: false`; schema import uses the document's fields as they are). Existing types gain one through the admin panel or the CLI; nothing is added by a migration, so every field still comes with its schema event.

### Reading thumbnails

A column `{ "thumbnail": true }` (key `@thumbnail` unless given) in `/api/query`, `/api/columns`, and realtime views returns, per record, `{ file, url, width, height }` or null:

- `url` is a signed media URL (ADR-0013) of the best small picture: the `thumb` rendition, else the video `poster`, else the image `web` rendition, else the original when it is a browser image (JPEG, PNG, WebP, GIF) up to 10 MB. Files without any of these (EXR not processed yet, documents) give no picture, and the next source is tried.
- One query per source for the whole page plus one query for the files and renditions.
- Realtime: the column depends on the types its sources read, so a new version marks shot thumbnails stale (`columns_stale`), and the client reloads the visible rows' column.

## Consequences

- No extra writes or events when versions are created; thumbnails follow deletes, permission changes, and new versions immediately.
- A picture cannot be filtered or sorted on (as any linked column). "Has a thumbnail" can be filtered through the own field (`is_null`).
- A file that is still being processed shows the next source (or nothing) until the client refreshes the column; the web client refreshes it after an upload finishes processing.
- Signed URLs stay the same within an hour (so browsers cache the pictures) and are valid for five hours or more; an open grid fetches the column again every hour. Stale notices refetch only the rows on screen; others are refetched when they are scrolled into view.
