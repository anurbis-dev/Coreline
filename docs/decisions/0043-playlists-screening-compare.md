# ADR-0043: Playlists, screening and version compare

- Status: accepted
- Date: 2026-12-01

## Context

Stage R5 of Sight's `docs/PLAN-coreline.md`: "Playlists / screening room, version compare". This is the dailies workflow: a coordinator gathers the versions to look at, the supervisor plays them one after another with the team, writes notes on each, and compares a version with an earlier take of the same shot.

What exists:

- **A `playlist` entity type** in the starter schema (ADR-0036): `code`, `status`, `date`, `owner`, `description`, `tags` and an ordered `versions` multi_entity. It is project-scoped, on in new projects, and is a normal record: permissions, journal, realtime views and the activity feed already apply.
- **List values keep their order.** A `multi_entity` value is stored as a JSON array in the order written (at most 1,000 links, `LIMITS.listItems`).
- **Bulk edits** (ADR-0017) compute `{ append }` and `{ remove }` from the current value inside the transaction, under a row lock, and can be undone.
- **The review screen** (ADR-0038 to ADR-0042) shows one file field of one record, with Sight's viewers, the annotator and its notes, live.
- **Sight's compare** (`app/static/compare.js`, `createCompare(host)`) shows several images or videos stacked (with swipe split lines, an RV-style wipe), tiled, in a row or in a column, Over or Difference, with one clock for every clip and a start offset per clip. Its media and server calls already go through the store (Sight R0b-3). It is not vendored in Coreline, and it cannot be embedded as is (see "Compare").

ShotGrid's own answer is a Playlist entity with a "Versions" connection that has a sort order, a Screening Room / RV Player that steps through it, and RV's compare modes. What is awkward there: the order lives on a connection entity of its own; the screening room is a separate application; adding versions to a playlist from a page is a modal flow with its own query.

## Options considered

### Where the order lives

1. **A connection table** (playlist, version, position), as in ShotGrid. Allows per-item data (a note per item, an in/out override). But it is a second mechanism next to multi_entity, needs its own permissions, journal events, realtime, filters and CLI, and hardcodes "playlist".
2. **The multi_entity array itself.** Already ordered, permissioned, journaled, live and filterable. Per-item data is not possible, but nothing asks for it yet (a note per version is a review note on that version).

### How the order is changed

1. **Write the whole list** with the record's version (`/api/batch`). Two people adding versions at the same time get a conflict, and the second one must redo it.
2. **Computed list changes** (`{ append }`, `{ remove }` and a new `{ move }`) evaluated on the current value under the row lock. Concurrent adds and moves both land.

### Screening

1. A screen of its own with its own player.
2. **The review screen with a list**: the same viewers, annotator, notes, keys and phone layout, plus a strip of the list's items and next / previous.

### Compare

1. A compare written in Coreline.
2. **Sight's `compare.js`, vendored unchanged** (ADR-0037's rule: Sight is the source of the shared viewer code), hosted by Coreline.

## Decision

### Playlists are data

- **A playlist is any record with an ordered multi_entity field whose one target type has a media file field** (see Screening). The starter `playlist.versions` is the common case; nothing in the code names `playlist` or `version` (rule 1). A studio can add an ordered list of versions to any type (a "client delivery", a "cut"), and screening works on it.
- **The order is the multi_entity array** (option 2). No new table, no migration.

### Computed list changes (server)

`compute` (bulk update, ADR-0017) gains two forms for ordered list fields (`multi_entity`, `tags`; a `multi_enum` value is kept in the field's order of choices, so `move` and `before` are refused on it):

- `{ "append": [items], "before": item }`: adds the items that are not in the list yet, in the given order, just before `before`. When `before` is not in the list (removed meanwhile), or not given, at the end. Items already in the list stay where they are.
- `{ "move": [items], "before": item | null }`: moves the items that are in the list, in the given order, just before `before`, or to the end when `before` is null, not given, or no longer in the list (or is itself moved). Items not in the list are ignored, so a move never adds a link that someone removed meanwhile.

Moved items and `before` are compared in their stored form (links as `{ type, id }`, tags trimmed) and refused when they are not valid items. Both run on the current value under the row lock, write one journal event per changed record, and are undone like any bulk edit. The 1,000-item limit applies to the result.

CLI: `coreline bulk ... --move field=JSON --before field=JSON`, and a list command for people who do not write JSON:

```
coreline links TYPE ID FIELD                                  # the list in order
coreline links TYPE ID FIELD --add REF... [--before REF]      # REF: id, or type:id
coreline links TYPE ID FIELD --add-filter JSON [--sort SPEC]  # every record the filter selects, in that order
coreline links TYPE ID FIELD --move REF... [--before REF]
coreline links TYPE ID FIELD --remove REF...
```

### Making playlists from lists (web)

- **"Add to…" on a grid** (a toolbar button): the selected records, or every record the grid shows. It lists the multi_entity fields of other types that can point at the grid's type (`playlist.versions` for versions), then the 50 records of that type in the project changed last, and "New …", which creates one with the records in one write and opens it. The order on screen is the list's order (grouped rows as grouped). More than 1,000 is refused with a message.
- **Order** on the record page: a list field shows "Play" (when it can be screened) and "Order", a sheet with the links in order, a drag handle (pointer and touch) and up / down / remove buttons for keyboard and small screens. Each change is a `{ move }` or `{ remove }`; the sheet watches the list record live.

### Screening (web)

- **Route `/review/:type/:id/:field` stays the one-file review.** Screening is `/screen/:type/:id/:list` (`/screen/playlist/12/versions`), with `?at=TYPE:ID` for the item on screen (replaced in history as the user steps, so the link opens the same version). The media field of an item is the first `file` field of its type that is not the type's own picture (its first thumbnail source, ADR-0028: a shot's `thumbnail` is a file field), or `?media=FIELD`. A version plays `media`; lists of shots or people offer no "Play".
- **The screen is the review screen** with a list: the same viewer, annotator, notes panel, live rows and capabilities for the item on screen. Notes stay per version, as today.
- **Navigation:** previous / next buttons and a position ("3 / 12") in the bar; `PageUp` / `PageDown` (free in Sight's annotator and the viewers) and `Alt+←` / `Alt+→`; a strip of the items (thumbnail, name, status) that opens as a panel on the left on desktop and as a sheet from the bottom on a phone. "Play through" (off by default): a video that ends moves on to the next item and plays it.
- **Live:** the screen watches the list record through the realtime record view (rule 5): added, removed and reordered items show at once; the item on screen stays on screen when it is removed from the list (marked "not in the list").
- **The next item is read ahead** (its review and signed URLs): the step opens from that copy when it is less than ten minutes old (`refresh(aid, { recent })` in the review store), and the annotator re-reads rows older than a few seconds as before.

### Compare (web)

- **Sight's `compare.js`** is added to the sync's `FILES` (Sight 0.157.0 and later; pinned at `a56ae4e`, 0.160.0), never edited here. Coreline hosts it from the review screen and the screening: a "Compare" button in the review bar for pictures and videos.
  - `host.container` is a box over the review frame, so Coreline's top bar stays and the phone layout works.
  - `host.store` is the review store. It has no RAM window and no scrub copy, so compare seeks the files (Sight 0.157.0 skips `video.*` and `convertForPlayback` when the store lacks them). Since ADR-0107 the store offers the worker-made scrub copy (`convertForPlayback(…, "scrub")`, `video.scrubUrl`), so a drag seeks each lane's copy; still no RAM window.
  - `host.mediaSrc` is the signed `web` rendition.
  - `host.t` is `sightT` (`sight.compare.*` in Coreline's catalogs, else Sight's English).
  - `host.guides` is false. There is no ✎ and no `?` button: there are no `onAnnotButton` / `showHelp` hooks.
  - ⤢ on a layer opens that take: the screening's own item when it is in the list, else its review screen.
- **What it opens with:** the file on screen and one other take of the same thing: the first that has a picture or a video among the three newest takes made before it, then the newest other takes, then its neighbours in the screening. "+ Add" offers up to 12 other takes (newest first) and up to 12 screening items around it, so a compare costs at most about 25 review reads however long the list. Layers are named by their records.
- **Other takes of a record** are the records of its type that share its first filled single link field, in the type's field order, to another type that is not a person. For a version that is its task, else its shot or asset. No setting: the field order in the schema decides (rule 1), and an administrator changes it by reordering the fields.
- **First step: view and synced playback**, with no annotating inside the compare. Notes are written per version on the review screen. Annotating in compare (Sight's second annotator, notes that remember the comparison in FORMAT.md `compare`) is a later step.
- **Sight changes it needed** (asked 2026-12-01, done in Sight 0.153.0 and 0.157.0):
  - relative imports;
  - strings through `labels.js` / `host.t`;
  - `host.container`;
  - bar buttons hidden without their hooks (`onAnnotButton`, `showHelp`, `guides: false`);
  - optional `store.video` / `convertForPlayback`;
  - the A / B flip key `X`.

## Consequences

- No migration and no new table. Existing playlists keep their order.
- `compute` gains `move` and `before`; the bulk route's schema allows two keys in a change (`append` + `before`, `move` + `before`).
- A list has no per-item data (an in / out override per version in one playlist). If that is asked for, an item becomes a record of its own (option 1) with an ADR of its own.
- The screening screen is the review screen: anything added to the review (3D, pictures, notes mirror) works in screening too.
- Measured against the budgets: a step reads one review (cached when read ahead) and sends no list request; the list is one record read plus its live view.

## Amendment (2026-12-28): notes in the compare

The compare is no longer view-only: notes and drawings are made there with Sight's second annotator and store the comparison (FORMAT.md `compare`). See ADR-0111.
