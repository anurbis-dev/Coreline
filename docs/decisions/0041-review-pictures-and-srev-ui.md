# ADR-0041: Review pictures and `.srev` on the review screen

- Status: accepted
- Date: 2026-12-01

## Context

Stage R3 of Sight's `docs/PLAN-coreline.md`, "Coreline: pictures and files":

- Shots (screenshots, pictures attached to notes, reference images) go through Coreline's resumable uploads, with a table from a FORMAT.md shot id to a Coreline file id.
- `.srev` import and export in the review screen's UI, on a desktop and on a phone.

Much of the first item already exists:

- **R1 (ADR-0037).** The table `review_shots` maps `(review, shot id)` to a file. `PUT /api/review/.../shots/:shotId` links the caller's own upload. Shots come back with signed URLs in `GET` and in realtime deltas. `.srev` export and import exist as routes and as `coreline review export|import`.
- **R2 (ADR-0038).** The store's `putShot` uploads a picture through the resumable uploads and links it under its content id (the first 16 hex digits of its SHA-1). `shotUrl`, `shotSrc` and `shotBlob` show it.
- **ADR-0039.** Linking a shot needs `write`. Reading a review, its shots included, needs `view`.

What is missing:

- The annotator's export menu and its Import entry only appear when the store has `exportReview` and `importReview` (Sight's store contract, `docs/ARCHITECTURE.md` "Annotator store"). Coreline's store has neither.
- The annotator answers a `.srev` dropped on the picture by leaving it to the page ("the page's own drop handler takes it"). `ct-review` has no such handler.
- Sight's import answer has a shape the annotator reads: `{ ok, asset_id, added, updated, deleted, author, deleted_here, at }`, a 404 for media that is not in the library, and `detail` for errors. Coreline's import route answers `{ changed, stats, seq, shotsAdded, shotsSkipped }` and `{ error }`.
- Sight's `exportReview` has four kinds: `pdf`, `html`, `zip` and `package`. Sight builds the first three on its own server, from a report payload the annotator gathers in the browser. Coreline has no report builder.
- Nobody has checked the shot path end to end in a browser: screenshot, region, reference image, reload, second window.

## Options considered

1. **Implement every export kind.** Port Sight's PDF, HTML and ZIP builders to the server, or build them in the browser. This is a large amount of code that duplicates Sight, for reports nobody has asked Coreline for yet. It also does not belong in R3.
2. **Offer `package` only, and hide the other kinds.** The store implements `exportReview("package")` and `importReview`. The screen hides the three report kinds, the sequence exports and the export backdrop setting, with a CSS rule scoped to the review frame. Sight is asked for a store member that declares the kinds a store supports, so that the CSS rule can go.
3. **Add a separate Coreline Export / Import UI next to the annotator.** This gives a second set of controls for the same thing. It also skips the annotator's own steps: flushing the write queue first, reloading the file after an import, and the toasts.

## Decision

Option 2.

### Export

`store.exportReview("package")`:

- Reads `GET /api/review/:type/:id/:field/export` and hands the result to the browser as a download.
- Names the download after the media file, with its extension replaced by `.srev` (`shot010_v003.mov` becomes `shot010_v003.srev`), as Sight names its packages. If there is no file name, it uses the server's `<type>-<id>-<field>.srev`.
- Answers `{ name }` for the annotator's toast.
- Uses a hidden `<a download>` with an object URL. This works in desktop browsers, on Android and on iOS Safari 13 or newer.

The other kinds reject with an error, and the screen does not offer them. Export needs the `view` capability, as `GET` does.

### Import

There are two entry points, and both go through the annotator's own `importFile`, so the queue is flushed first and the file reloads afterwards:

- the menu's Import entry: a file picker, which also works on a phone;
- a `.srev` or `.sightreview` file dropped anywhere on the review screen.

`store.importReview(bytes)`:

- **Reads the file in the browser** as UTF-8 JSON, with a BOM accepted (FORMAT.md). A file that is not JSON is refused there with "not a Sight review file". A file over 64 MiB is refused there too, because the route's body limit is 64 MiB.
- **Posts the JSON** to `POST …/import`.
- **Then reads the review again** (`refresh` with `fresh`). The annotator's reload then shows the imported rows, and their new pictures have signed URLs without waiting for the realtime delta.
- **Answers a Response in Sight's shape:**
  - success: `{ ok: true, asset_id, added, updated, deleted, author, deleted_here: 0, at }`, where `author` is the package's `author` and `at` is the time of the request;
  - an error: `{ detail }`, with the status kept. 403 and 413 get Coreline's own messages. A 400 keeps the server's message, which repeats Sight's package checks ("this review file was made by a newer Sight").

Two more decisions:

- **A bundle with one clip is imported as its package.** Sight's `.srev` bundle (FORMAT.md "Bundle") holds several clips. Its clips name other files, so the server still refuses a bundle of two or more clips. A one-clip bundle is what Sight writes when a reviewer answers one clip of a multi-clip HTML review. The server takes it, in `importReview`, so `coreline review import` takes it too. Sight checks the bundle's header the same way: `version` and a non-empty `packages`.
- **There is no "restore deleted rows" pass.** Sight's second import pass (`?restore=1&before=`) revives rows that were deleted locally after their last edit. It is Sight-only code outside `mergeRows` (`Library.import_annotations`, "not in the JS port"). Coreline merges only through the vendored `mergeRows`, so `deleted_here` is always 0, and the annotator never offers the pass. If studios ask for it, it is proposed to Sight's `review-core.js` first, so both servers share it.

Permissions are unchanged (ADR-0039):

- The server refuses an import without `write`, before it stores any picture.
- The annotator hides Import without `write`.
- An import that would change a note's state or the review state also needs `noteState` or `reviewState`, and is refused whole without them.

### Shots

There is no new table or route: `review_shots` (R1) is the shot id to file id table, and `putShot` (R2) is the upload. R3 verifies the whole path in a browser on desktop and phone widths, against a local server:

- a screenshot and a region attached to a note;
- a reference image (the image tool, and a picture file dropped while drawing);
- a reload, and a second window receiving the picture live;
- an export, then an import into another record, which carries the pictures along.

### Hidden controls

- **The rule.** One CSS rule in `app.css`, scoped to `.ct-review__light`, hides `[data-ex=pdf]`, `[data-ex=html]`, `[data-ex=zip]`, `.an-mseq` and `.an-mbg` in the annotator's menu. The vendored file stays unchanged (ADR-0037).
- **Reviewer name.** Sight's reviewer-name button (`.an-user`) is hidden too. The author is the signed-in user (ADR-0037), so there is no name to set, and without `host.userPanel` the button is empty.
- **Asked of Sight.** An optional store member, `exportKinds` (for example `["package"]`), that the annotator reads where it now checks `store.exportReview`. When the pin brings it, the store sets it and the CSS rule goes.

### CLI (ADR-0012)

- No new server capability needs a new command. `coreline review export` and `coreline review import` already cover the routes.
- The one-clip bundle reaches the CLI through the same server function.

## Consequences

- Reviewers can hand a review to Sight users and take their answers back from the review screen, without the CLI.
- A `.srev` from Sight's HTML page (a reviewer without Sight) imports straight into the record. This includes the one-clip bundle that page writes.
- PDF, HTML and ZIP reports are not available in Coreline. When they are wanted, they are a stage of their own. Sight's builders could then become a shared module.
- The import reads the whole review again after every import. That is one more `GET`, small next to an import.
- A hidden menu item depends on the annotator's class names and data attributes. A Sight change that renames them shows the items again; clicking one gives the annotator's "Export failed" toast. `vendor-sight.test.js` does not catch this, so the `exportKinds` hook is the real fix.

## Amendment (2026-12-01): `exportKinds`

Sight 0.151.0 (pin ce78c07) took both asks:

- **`store.exportKinds`.** The annotator offers only the export kinds the store lists, the all-clips block included, and shows the export backdrop only for `pdf`, `html` or `zip`. Coreline's store sets `exportKinds: ["package"]`.
- **The reviewer-name button** (`.an-user`) is hidden when the host gives no `host.userPanel`.

The CSS rules of "Hidden controls" above are removed: the annotator no longer builds what Coreline does not support.
