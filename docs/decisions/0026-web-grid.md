# ADR-0026: Web grid on realtime views, and shared code in the browser

- Status: accepted
- Date: 2026-10-28

## Context

The web client needs its main screen: a grid of records of any entity type (tasks, shots, assets...) that follows the realtime protocol of ADR-0010, filters with the shared filter language (AGENTS.md rule 4), updates by key without refetching (rule 5), works on phones (rule 8), and stays within the budgets: first render from the server under 800 ms, smooth scrolling at 100,000 rows. Two questions are architectural:

1. The shared package (`packages/shared`) is TypeScript; the web client has no build step (ADR-0025). The filter builder needs the operators allowed per field type, and the cache stage needs the JavaScript filter evaluator. Copying them into the client would make two filter languages.
2. A realtime view sends ordered ids (up to 100,000) and then deltas with full records for changes only. The grid has to get the other records, link names (a task's shot, step, assignees), and keep a stable order while records change.

## Options considered

1. **Shared code**: (a) copy the operator table into the client: drifts. (b) A build step for the shared package: contradicts ADR-0025 for one package. (c) **The server serves `packages/shared/src` at `/shared/` with the TypeScript types stripped** (`node:module` `stripTypeScriptTypes`, the same erasable TypeScript the server already runs); the browser imports `/shared/filter/types.ts` and runs exactly the server's code. The client's `tsconfig.json` maps `/shared/*` to the package, so the import is type-checked too.
2. **Records for a view**: (a) fetch all records of the view at once: 100,000 records is tens of megabytes. (b) **Fetch only the rows in or near the viewport**, by id (`POST /api/query` with `id in [...]`, up to 200 per call), and keep fetched records in a map keyed by id; deltas replace records by key and are never refetched.
3. **Link names**: (a) linked columns (ADR-0020) for every link field: a column per field and target type, and `columns_stale` refreshes. (b) **A small client-side name cache keyed by (type, id)**, filled in batches by `POST /api/query` on the target type's display field (`displayField` of the schema), shared by every grid on the page.
4. **Order**: (a) re-sort locally on every change: needs every record loaded. (b) **The server's order at subscription time; a changed record stays where it is; a new record is added at the end** until the view is re-subscribed (sorting or filtering again, or a `reload`), as spreadsheets do while someone edits.

## Decision

- Shared code: option 1c. Only `packages/shared/src` is served, not `node/`, not tests, only `.ts` files whose path is plain letters, digits, `_`, `-` and `/`. Stripped output is cached in memory by file size and modification time and sent with an ETag.
- `ct-grid` is a generic page for any entity type: `/projects/:project/:type` (project-scoped types, the project condition is added to the filter) and `/data/:type` (global types). Its state is in the address (`q` search text, `f` filter JSON, `sort`), so a filtered grid can be shared as a link.
- One WebSocket per tab (`lib/realtime.js`) carries every view; after a dropped connection it reconnects with backoff and re-subscribes with `since`, so only changes are sent. `lib/live-view.js` holds the ids and the record map and applies `view` and `delta` messages by key (option 2b, order 4b). A record fetched by id never replaces a newer version received in a delta.
- Rendering is windowed: a fixed row height, rows in the viewport plus a margin are built, the rest is an empty spacer. Desktop and tablets get a table; below 40rem width the same list is drawn as cards (title, status, three more fields), with the same windowing.
- Link names: option 3b (`lib/links.js`). Names are not live: a renamed shot shows its new name after the page is opened again. This is acceptable for a prototype and is revisited with the IndexedDB cache.
- Filters are built in a dialog with nested all/any groups; operators per field type come from the shared `OPERATORS_BY_TYPE`; relative dates use the shared `DATE_UNITS`. The server validates the filter; its error is shown under the toolbar.
- Status and choice cells are edited in place through `/api/batch` with the record's version; a 409 conflict shows a message and the delta brings the current value.
- IndexedDB cache: not in this step. It comes in the same stage, storing the record map and view ids per view with their `seq`, rendering from cache first and subscribing with `since`.

## Consequences

- The browser and the server run the same filter code; a change in `packages/shared` is live on reload like the client's own files. Shared modules must stay free of Node APIs (anything Node-only goes to `packages/shared/src/node`), and the client tsconfig type-checks them against the DOM library only.
- Scrolling to a part of the list that was never loaded shows placeholder rows until the records arrive (one request per 200 rows).
- New records appear at the bottom until the grid is sorted or filtered again; this is visible but predictable.
- Link names are cached per page load; with the IndexedDB stage they move into the normalized store and get updated from deltas of their types.
- The first-load size and the budgets are measured once the grid is in use with real data (STATUS "Technical items").
