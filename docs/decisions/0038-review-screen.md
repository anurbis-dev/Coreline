# ADR-0038: Review screen (Sight's annotator hosted in the web client)

- Status: accepted
- Date: 2026-11-26

## Context

Stage R2 of Sight's `docs/PLAN-coreline.md` is the review screen in Coreline's web client. It has Sight's desktop look:

- the lightbox or player on the left, the notes panel on the right;
- on a phone, the notes go under the player.

The screen hosts Sight's own `annotate.js` and viewer modules. They are vendored unchanged (ADR-0037, `npm run sync:sight`).

`annotate.js` makes no server call of its own. Everything goes through `host.store`, a contract defined in Sight's `docs/ARCHITECTURE.md` "Annotator store". Sight's own implementation is `app/static/sight-store.js`.

Coreline needs a store over the R1 review API (docs/API.md "Review"). Three facts shape it:

- **The annotator keeps its own write queue.** It lives in localStorage, is replayed after a reload, and calls `writeRow` for each entry.
- **A patch carries only the changed columns** (`data`, `z_index`, `color`, the box, `shape_kind`, `updated_at`).
- **The server merges full rows** (`PUT …/rows/:rowId`, `POST …/rows`) and never replaces them.

## Options considered

1. **A PATCH route on the server that takes changed columns.** It is one more write path and one more merge input. The server would still need the stored row to merge, which it already has. But the store contract also says that a patch of a row that is gone on the server is skipped. The client then has to know that rule anyway.
2. **The store keeps the last copy of every row it has seen and sends full rows.** The copies come from the review's GET, live deltas and write answers. A patch is that copy with the changed columns laid over it. The server API stays as R1 made it. A row the store has seen as deleted, or does not know after a fresh read, is skipped and never revived.

## Decision

Option 2. The store is `apps/web/src/lib/review-store.js`.

- **Asset id.** The annotator's asset id names a review: `<type>/<id>/<field>`. The annotator writes rows with `target_asset_id`. Rows are sent as FORMAT.md rows, with only the stored columns, so `scope`, `target_asset_id` and `deleted_at` are never sent.
- **Writes.**

  | Annotator write | Sent as |
  |-----------------|---------|
  | create | `PUT …/rows/:rowId` with the full row (an upsert through the merge) |
  | patch, batch | `POST …/rows` with full rows built from the cached copies, one merge per review in the batch |
  | delete | `DELETE …/rows/:rowId?deletedAt=<the queue entry's time>` |

  `mergesOnServer: true`. The server stamps the authors (ADR-0037), so `host.author()` is only what the annotator shows before the echo arrives.
- **The cache orders copies by journal seq**, not by stamps. Each copy comes from a GET snapshot, a delta or a write's answer. A note's `updated_at` can be later than its tombstone's `deleted_at`, because a reply is merged at server time and the delete carries this browser's clock. Stamps would therefore keep a deleted note alive in the cache.
- **Session ended.** A 401 answer fires Coreline's sign-in event and goes to the queue as a retryable 503. The queue drops other 4xx answers for good, and a session that ends must not cost queued edits.
- **Replayed writes.** A patch or delete names only the row id. The store remembers the row's review in localStorage (`coreline-review-targets@<user>`) from the row's first write until its delete lands, at most 5,000 rows per user.
  - A queue entry replayed after a reload therefore finds its review. The store reads that review before it patches. On page hide there is no time for that read, so the store answers 503 and the entry stays stored.
  - A row no review in this browser knows answers 404, which the queue treats as refused for good. Its badge shows it.
- **Queue prefix.** It is `coreline-annot-outbox:u<user id>:`. The plan's `coreline:<host>:<user>` would break the annotator's rule that no part of the prefix holds ":". The host is not needed either, because the browser keeps storage per origin. The user part keeps one user's queued writes from being replayed under another user's session on a shared workstation.
- **Review state.** It is the review's status row (FORMAT.md). The store keeps its id, extends its `history`, and PUTs it. The answer's merged history is what the annotator shows.
- **Shots.**
  - A picture is uploaded through the resumable uploads, then linked with `PUT …/shots/:shotId`.
  - Its id is the first 16 hex digits of the bytes' SHA-1, as Sight's `review.put_shot` makes it. The same picture is therefore the same shot everywhere.
  - The same picture is put once: a known id is not uploaded again. A 409 (the id is linked to another file) means the same bytes.
  - Until the live delta brings the signed URL, the picture shows from an object URL.
- **Signed URLs.**
  - The media and shot URLs come from the review's GET. The store reads the review again 10 minutes before the URLs expire, and on demand (`refresh`, after a 403).
  - The playable media is the file's `web` rendition (video or image), falling back to the original.
- **Live updates.** `store.watch(aid, applyRows)` subscribes with `review_sub` from the GET's `seq`. Each `review` or `review_delta` message updates the cache and goes to the annotator's `applyRows` by id. A whole `review` message (after a reload) passes its tombstones as rows with `deleted_at`.
  - On the socket, a review subscription keeps its own position: the `seq` of its last `review` or `review_delta`. A `reload` notice subscribes again from there.
- **Settings.** `host.getSetting` / `putSetting` go to Coreline's personal storage (ADR-0034, per user in this browser).
- **The screen** is `ct-review` at `/review/:type/:id/:field`.
  - **Entry point.** A record's file and image fields link to it ("Review").
  - **Lifetime.** The store, the annotator and the frame element are made once per page. The annotator's write queue takes the first store for the life of the page, and each annotator adds page listeners of its own. The annotator also adds a window listener per frame element. So the screen mounts the one annotator into the one frame and unmounts it on leave, and the store stops re-reading a review's signed URLs once no screen shows it (`release`). A lost subscription closes the screen before it shows the notice, so nothing on it can still write. If another user signs in in the same tab, the page reloads.
  - **Layout.** The frame (`.light`) holds Coreline's bar and the viewer stage. On a wide screen, the annotator puts its notes panel on the right. Below 720 px of the frame's own width (`narrowAt`, Sight R0d), it puts the panel under the player.
  - **Bar buttons.** Draw, Notes and the eye use the ids the annotator wires (`#annoBtn`, `#notesBtn`, `#drawEyeBtn`).
  - **Keys.** They go to the annotator's `onKey` while the screen is open.
  - **Theme.** Sight's `--an-*` tokens map onto Coreline's theme in `app.css`. Sight's own page resets buttons, so a zero-specificity rule does the same inside the frame.
- **Viewer.** The image viewer is `viewers/image.js`. It shows the `web` rendition scaled into the native size (`docSize`), so drawings are in the original's pixels (FORMAT.md).
  - **File kind.** A file the media worker has not processed yet has no kind, so its MIME type decides (`mediaKind`).
  - **Expired URL.** A load error re-reads the review once and sets the new URL.
  - **Video** uses `viewers/video.js` and its bar (`video-bar.js`, Sight 0.145.0, R0b-2). The bar's DOM (`.vbar` with `.vtrack`, `.vplay`, `.vcaches`, `[data-cur]`, `[data-dur]`, `[data-snd]`, `.vpop`, `[data-loop]`, `[data-mem]`) is the frame's, built by `ct-review`; Sight's module paints and wires it, and the annotator puts its note marks on the track. Coreline has no server-side RAM window, scrub copy or scrub sound: `startVideoCache` only sets the signed URL of the `web` rendition, and the other cache, scrub and sequence hooks do nothing. A play button and Space play / pause; a click on the picture does too (view2d.js).
- **Strings.** The annotator, the viewers and the video bar read their texts through `host.t` (Sight R0e, `labels.js`). Coreline passes `sightT`: the key `sight.<key>` from Coreline's catalogs (`tOptional`, which reports nothing when the key is missing), else Sight's own English. English needs no keys; a second language translates `sight.*` keys.
- **Types.** `annotate.d.ts`, `viewers/image.d.ts` and `viewers/viewer.d.ts` sit beside the vendored scripts. They are Coreline's own files, like `review-core.d.ts`, so `checkJs` never reads Sight's code.
- **Content Security Policy.** `style-src` allows `'unsafe-inline'`.
  - The annotator injects its stylesheet and writes style attributes in its markup, and the vendored files cannot change.
  - Hashes would change with every pin move and would not cover attributes.
  - Scripts stay `'self'` only.
- **Left out for now** (optional members, hidden by the annotator): `versions`, `previews`, `trackers`, `dictation`, `convertForPlayback`, `exportReview`, `importReview`. `.srev` in the UI is R3.

## Consequences

- The review API stays as R1 made it. The client cache is bounded by the reviews opened in the tab.
- **A stale cache can revive a row.** Say another user deleted the row, and no delta has arrived yet, for example while the socket is down and HTTP still works. A patch then sends the full row with a newer stamp, and the merge brings the row back. A server-side "only if live" flag on `POST …/rows` would close this gap. It is left until real use shows the gap matters.
- **User-facing strings inside `annotate.js` are Sight's English text.** The vendored file cannot be edited, so Coreline's i18n (rule 7) covers only the screen around it. A label hook is to be proposed in Sight before a second UI language ships.
