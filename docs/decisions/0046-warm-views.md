# ADR-0046: Warm views between pages

- Status: accepted
- Date: 2026-12-02

## Context

Speed and live updates without a page reload are the main reason Coreline exists (ARCHITECTURE "Principles", AGENTS.md rule 5). Yet every move between pages rebuilt the page from the network: the shell creates a new page element per address (ADR-0025), and each page created a new `LiveView`, subscribed, waited for the id list, then fetched the rows (`POST /api/query`) and pictures (`POST /api/columns`). Going back to a tab seen a second ago drew "Loading…", then placeholder rows, then rows, then pictures: three or four visible frames and one to three round trips. This is the ShotGrid behaviour Coreline is meant to replace.

ARCHITECTURE "Caching" already promises a client store from which "a page renders from cache first, then deltas are applied", and ADR-0026 planned an IndexedDB cache. Neither existed.

## Options considered

1. **Keep page elements alive** (detach on leave, attach again on return). Instant, but every page must handle being detached (timers, listeners, focus, schema changes while hidden), and memory grows with whole DOM trees.
2. **Keep views alive in memory** (this ADR). A page's realtime subscription outlives the page for a while; the server keeps sending deltas to it. A page opened again takes the same view and draws at once from the ids and records it holds. Pages stay simple: they are built anew, from data that is already there. Windowed rendering (ADR-0026) makes building a page from held data cost milliseconds.
3. **IndexedDB store** keyed by (type, id) with view id lists and `seq`. Also helps the first load after a reload and offline reading, but needs a `since` resume for a new connection, invalidation when permissions change, and wiping on sign-out from disk. It is the next step, not a replacement: option 2 is the in-memory layer it will fill.

## Decision

Option 2, as `lib/view-cache.js` (one `ViewCache` per tab, in `lib/views.js`, on the tab's single WebSocket):

- A page opens a view with `views.open(spec, source)` and gets `{ view, release }`. The key is the subscription itself (type, filter, sort, time zone, linked columns) with object keys sorted, so the same view opened from another page or with keys in another order is the same entry. The first opener's `source` (how records are fetched) is used; the same subscription fetches the same records anyway.
- `release` (page closed, filter or sort changed) leaves the view subscribed and idle. Idle views are kept per pool: 8 page lists and 12 parts of record views (a record view opens up to four: the record, its tasks, its notes, a linked list), so clicking through records in the inspector does not push the other tabs' lists out. With the views on screen this stays well under the server's 50 subscriptions per connection. The least recently opened view of a pool is ended first, and a view idle for 10 minutes is ended. A view the server refused is ended at once, and so is the grid's previous view while a search is being typed (`release(false)`), so half-typed searches do not fill the cache.
- An idle view applies every delta but fetches nothing (`LiveView.active = false`): stale linked columns wait until it is shown again, then only the rows on screen are fetched.
- Rows created while a view is idle are added at its end (ADR-0026 order rule). When such a view is opened again, the same subscription is sent again with `since` (`realtime.watch().resend`): the server answers with an id list in its order, then the records changed since the last delta, so no change falls between two subscriptions and every record held stays.
- Permissions (AGENTS.md rule 3): when the server drops a view with `reload` (access or schema changed, or too many changes missed), an idle view is ended at once, since its records may hold fields no longer visible. A shown view throws its records away when the next id list arrives (`LiveView.stale`) and refetches the rows on screen; a fetch that started before the reload keeps nothing.
- Signing out or in forgets every view (the connection closes with all its subscriptions). A schema change ends idle views, and views shown at that moment are ended when their page lets them go (a generation counter), since their fetchers may name old fields.
- A view refused while idle (for example at the server's subscription limit) subscribes anew when opened again instead of showing the error.
- Grid pages share one map of decoded pictures, keyed by type, record and URL, so a grid opened again shows its pictures in the first frame.
- Users: the grid, My tasks, the notes list, and the record view (the record and its task and note lists).

Also in this change, the project bar keeps its tabs when the project, schema, settings and name are the same and only moves the highlight; and a tab reserves the width of its bold label, so making a tab active no longer shifts the tabs after it.

## Consequences

- Going back to a tab, a record, or a previous sort is drawn in the first frame with current data; nothing is fetched unless rows that were never loaded come into view.
- Each tab holds up to 20 more server subscriptions. The hub evaluates each change against them (ADR-0010 budgets); measure with the bench once real projects run, and lower the limit if the hub's per-change cost shows it.
- Memory holds the loaded rows of up to 20 idle views: only rows that were on screen (plus the prefetch page), not whole tables.
- Link names (`lib/links.js`) and activity lists of the record view are still fetched per page; they move into the store with the IndexedDB step.
- On a reconnect, subscriptions are sent again oldest first, so idle views go before the shown ones. With at most 20 idle views and the 50 limit this is not reached today; if pages ever need more, send shown views first.
- Next: the IndexedDB layer under this cache (records by (type, id) with version, view ids with `seq`), so the first page after a reload also draws from cache.
