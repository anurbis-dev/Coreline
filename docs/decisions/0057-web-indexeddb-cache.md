# ADR-0057: Persistent cache under the warm views (IndexedDB)

- Status: accepted
- Date: 2026-12-07

## Context

ADR-0046 keeps views a page closed subscribed in memory, so moving between pages draws in the first frame. A full reload or a new tab still starts from nothing: session, schema, id list, `POST /api/query`, `POST /api/columns`, link names, activity, three to five round trips and visible "Loading…" frames before the first row. ARCHITECTURE "Caching" and ADR-0046 name the next step: a store in the browser so the first page after a reload also draws from cache, then catches up with `since`.

A store on disk changes the rule-3 picture (AGENTS.md: a field the user cannot see must never appear in any response, event, or cache). Data outlives the tab, the session, and the permissions it was sent under; another person may sign in on the same browser; the server's database may be restored to an older state. The design has to make those cases safe first and fast second.

Constraints: no dependency (vanilla JS, ADR stack), reads on the critical path must be one IndexedDB transaction, writes off the critical path, private windows and browsers without IndexedDB keep today's behaviour, phone screens unaffected.

## Options considered

1. **Normalized store**: records by (type, id) with version, views as id lists with `seq` (the shape ARCHITECTURE sketches). One copy of each record, but a view's `seq` and its records are written apart, so a crash or a race between two writes can store a `seq` newer than some record (a change then never comes back with `since`). It also needs reference counting or a sweep to delete records no view uses, and a page open reads hundreds of separate keys.
2. **One snapshot per view** (chosen): a view's ordered ids, its `seq`, the records it had loaded in its first positions and their linked column values, in one object written atomically. A record shown by two views is stored twice; the caps below bound that. One `get` per view on open, no sweeping, `seq` and records always agree.
3. **Cache API / service worker** caching HTTP answers: cannot follow deltas, keys by URL, and a service worker adds update and scope problems for no gain over option 2.

For validating what is stored:

a. Show stored data at once, check permissions afterwards: the fastest first frame, but data from before a permission change could be shown for the length of a round trip. Not acceptable under rule 3.
b. **Validate with the session request the app already makes** (chosen): `GET /api/auth/me` (the shell waits for it anyway) also returns a cache epoch. The IndexedDB read runs in parallel with it, and stored data is used only when the stored owner and epoch match. The first frame waits for one request that was already on the critical path, and nothing stored from before a permission or schema change is ever drawn.

## Decision

### What is stored, and for whom

- One database per origin, `coreline-cache` (the browser already separates servers by origin), holding **one person's data at a time**. A `meta` record names the owner (user id) and the epoch the data belongs to. Any other user, a sign-out, or a session that turns out to be gone clears every store before anything else is read or written; two people's data never sit side by side on one browser.
- The **cache epoch** is `GET /api/auth/me` → `cacheEpoch`: the server version, the metadata version (`meta_version`, moved by every schema and project configuration change) and the permissions version (`permissions_version`, moved by role, group, membership, account and admin changes). A different epoch clears the whole store. Coarse on purpose: these changes are rare, and per-type invalidation can come later if administrators change the schema often.
- Stores (IndexedDB version 1; an upgrade from an unknown version drops and recreates the stores, since everything in them can be fetched again):
  - `meta`: `owner` `{ userId, epoch }`, `index` (per view: size and last use; per page address: the views and documents it opened; per document: last use).
  - `views`: by the ViewCache `viewKey` (ADR-0046): `{ ids, seq, records, columns, columnsAt }`. Records are exactly as the server sent them (from `POST /api/query` or a delta), only for the first 300 positions that were loaded; the id list is stored when it has at most 20,000 ids.
  - `docs`: small answers by key: the schema per project (`schema:`, `schema:<project>`), link names (`names`), a record page's activity and tab counts (`record:<type>:<id>`).
- Caps: 40 views and 40 MB estimated (JSON length) for views, 300 documents; the least recently used go first. Pictures' signed URLs older than 3 hours are not drawn from the store (they last at least 5).

### Reading: one transaction per page open

- On start, before the session answers, one read-only transaction loads the owner, the index, the views and documents the current address opened last time, the studio schema and the link names. It is used only once `/auth/me` confirms the owner and the epoch; a read slower than 200 ms is not waited for.
- `ViewCache.open` takes a preloaded snapshot synchronously: the `LiveView` is filled (ids, records, columns, `ready`) before the page's first draw, and the subscription is sent with `since` = the stored `seq`. For a view not preloaded (a page first opened later in the session), the snapshot is read asynchronously and the subscription waits for it; a failed read subscribes without `since`.
- `loadSchema` reads `schema:<project>` from the store when the epoch matches (the epoch moves with every metadata change, so the stored schema is the current one), so pages leave "Loading…" in the same task.
- Link names from the store are shown at once and fetched again once per session in the background; a renamed record corrects itself without a reload. A record page shows the stored activity and counts at once and replaces them when the fresh answer arrives.
- Data drawn from the store counts as unconfirmed until the view's `since` subscription answers: the footer keeps its "Connecting" state, and missing rows are fetched as usual.

### Catching up, staleness and races

- A view resubscribed with `since` holds ids from now but records from `since` until the server has sent the records changed in between. The server now ends that catch-up with `{ t: "caught_up", sub, seq }` (additive; older clients ignore it). Until then the view is stored with the old `seq` (the `since` it sent), never the new one, so a reload in the middle replays the gap instead of losing it.
- `reload` messages carry a `code`: `catch_up` (too many changes since `since`), `access` (permissions changed, or a review's record left the user's view) or `schema`. A missing code counts as `access`.
  - `catch_up` on a shown view keeps its rows on screen, takes the new id list, and refetches the records shown by key (the rows are replaced in place, no placeholder frame); idle views end as today.
  - `access` and `schema` keep today's behaviour in memory (ADR-0046: idle views end, shown views throw their records away with the next id list) and clear the whole store, then ask `/auth/me` for the new epoch before writing again. Writes started before the clear are dropped (a generation counter), so a schema or records fetched under the old permissions cannot be stored under the new epoch.
- The server's `hello` now also carries `head`, the journal's last event. A view whose `seq` is ahead of it (the database was restored or reset) is treated like an `access` reload. (`hello.seq`, the hub's position, may lag the journal by a few events under load, so it is not used for this.)
- A subscription waiting for its id list keeps its `seq` while deltas for other views arrive, so a reconnect in between asks from the records it really holds.
- A view is never written while it is not ready, refused, or stale after a reload; a write transaction first reads `meta` and does nothing when the owner or epoch differs from the ones this tab validated (another tab signed in as someone else, or a newer epoch).

### Writing: off the critical path

- A changed view or document is marked dirty; a flush runs in an idle callback (at most every 2 seconds, or when the tab is hidden) and writes everything dirty in one transaction. A page open never waits for a write.
- No IndexedDB (private windows of some browsers, blocked storage), or any IndexedDB error, turns the store off for the tab: the client behaves as before this ADR.

### Scroll position

- The grid and the record page keep their scroll position in the history entry (`history.state.ctScroll`, written at most every 300 ms while scrolling). Back, Forward and a reload of the same entry restore it once the rows it needs are drawn; a new navigation starts at the top. With rows coming from the warm views or the store, the restored position lands in the first frame.

### Measuring

- The grid marks `coreline:first-rows` (`performance.mark`, detail `{ source: "cache" | "network" }`) when it first draws rows after a page load, and logs the time since navigation start with `console.debug`.

## Consequences

- After a reload, the grid, My tasks, the notes list and the record view draw their rows from the store as soon as the session answers, then apply the changes since `seq`. Link names and recent activity appear with them.
- Rule 3: only what the server sent to this person is stored, as received; it is drawn only after the server confirmed the same person and the same permissions and schema; a permission or schema change, a sign-out or another person clears everything. The data stays on the disk of a browser whose session expired until the next start (then cleared): the same exposure as the browser's own HTTP cache.
- Protocol: `caught_up` and `reload.code` are additive (docs/API.md). Other clients (agent, CLI) may ignore them.
- A server upgrade clears every browser's store once (the version is in the epoch).
- Each tab writes at most one transaction every 2 seconds while deltas arrive; measure on a busy project and lengthen the interval if writes show in profiles.
- Not covered yet: offline reading. Schema changes drop only the touched types since ADR-0060, which also takes the metadata version out of the epoch.

## Amendment (2026-12-07): the top bar and more scroll positions

- **Top bar from the store.** "My projects" (`/me/projects`) and the studio UI settings (`/ui-settings`) are stored as the documents `projects` and `ui-settings` and read by every page-open read, next to `schema:` and `names`. The top bar draws them in the first frame and asks the server behind them (`storedThenFresh` in `store.js`). The epoch does not cover these answers in full, because a UI setting is not a metadata change, so the stored copy is never the last word. A different answer replaces it, is stored, and redraws the bar (the project count, or the project bar through the `uiSettings` `change` event). After this client changed members or settings itself, the stored copy is skipped until the server answers again.
- **Membership changes made elsewhere.** A permission change clears the store (`reload` with `access`), and the clear now also reloads "my projects", so the top bar's count follows a membership change made in another client.
- **Scroll position in My tasks and the notes list.** Both use `scrollKeeper` (`router.js`), with the same history-entry storage as the grid and the record page. The position is applied once the content is tall enough, or once it is complete for lists whose rows differ in height (notes). A scroll by the person, or a new filter, cancels it.
