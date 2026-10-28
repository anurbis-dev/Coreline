# Status

Last updated: 2026-10-28

## Current stage

Stage 0: done, except running the install on a real rented server (none chosen yet; GitHub Codespaces covers trying the system).
M1 (schema and data core): done and merged.
M2 (users and permissions): done and merged (#11).
M3 (event journal and realtime): done and merged (#12).
Agent spike: done and merged (#13).
CLI: done and merged (#15).
Media pipeline (requested by the owner ahead of the roadmap): done and merged (#16).
HTTPS deploy: done and merged (#17).
Agent launch and Blender add-on (M7 technical part): done and merged (#18).
Upload limits, fair media processing, and original retention (ADR-0015): done and merged (#20).
Path templates and publishing (ADR-0016, requested by the owner): done. Step 1, the shared template engine: merged (#21). Step 2, configuration storage (studio document plus project overrides, versioned and journaled), `/api/paths/resolve` and `/api/paths/parse`, `cuetrack pipeline` and `cuetrack paths`: merged (#22). Step 3, publishing (plan and register with race-free versions, the publish record type chosen in the configuration), folders and work files on disk through `cuetrack folders|workfile|publish`, the agent's `/folders`, `/workfile`, `/publish`, and Blender buttons: merged (#23).
Bulk edits and undo (ADR-0017, requested by the owner): merged (#24).
Pinning a project's pipeline to a studio configuration version (ADR-0016): merged (#25).
Project software, detection by the agent, launching in project or task context (ADR-0018): merged (#26).
Schema management, project entity types, more field types (ADR-0019): merged (#28). Filters: relative dates, link type, multi-word search (ADR-0006 amendment): merged (#29). Linked columns: fields up the links, summaries and pivots down, with realtime stale notices (ADR-0020): merged (#30). Saved views, global search with per-type exclusion, activity feed (ADR-0021): merged (#31).
Project members, `{ "myProjects": true }` in rules, "my projects", copying a project's settings and team (ADR-0022): merged (#33).
Notifications (ADR-0023): merged (#34).
Storage adapters, S3-compatible (Cloudflare R2 and others) and Google Drive (ADR-0024): merged (#36). Verified against the owner's real Cloudflare R2 bucket `cuetrack` (bucket-scoped token; `S3_TEST_*` variables are set in the cloud environment, so `node --test apps/server/src/files/s3-live.test.ts` re-runs it). No server is deployed yet: the next infrastructure step is a test server (Oracle Cloud Always Free VM, or the owner's PC with a Cloudflare Tunnel) with `STORAGE=s3` pointing at that bucket.
Codespaces with R2 (#40, #41, `stage/codespaces-start`): Codespaces secrets `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (set as the owner's user secrets) switch a codespace to S3 storage under the `codespaces/` prefix (`docs/storage.md`, "In GitHub Codespaces"). Verified in the owner's codespace "Coreline space": server and media worker running, `cuetrack storage check s3` ok against the `cuetrack` R2 bucket. Fixed on the way: the server and worker were killed when `postStartCommand` ended (now `setsid`), secrets are not in a Compose container's environment (`start.sh` reads them from `/workspaces/.codespaces/shared/.env`), ffmpeg was never installed (no `sudo` in the image), and the codespace had no SSH server.
Local development on Windows (`stage/local-windows`): the server did not start on Windows (migrations folder resolved to `D:D:...`), fixed with `fileURLToPath`; three tests made portable (Python is `python` on Windows, Linux catalog paths, work file roots for the current system). `.claude/launch.json` runs the server as `cuetrack-server`.
The technical part planned for this phase is finished. Frontend (M4/M5) starts in a fresh session, per the owner: see "Next steps".
Web client prototype started (ADR-0025, `stage/m4-web-shell`): `apps/web` with no build step, served by the server itself (`apps/server/src/web.ts`, `WEB_ROOT`); i18n layer with JSON translation files (`apps/web/src/locales/en.json`), plural forms, English fallback, and a test that every key used exists; app shell (light DOM Web Components, one stylesheet on CSS tokens with a dark scheme, History API router); sign-in page on the cookie session (wrong password, too many attempts, network errors, return to the requested page), start page with "my projects", sign-out. Checked in the built-in browser at phone and desktop widths against the local server. The owner reviews the UI themselves at http://localhost:3000, not through screenshots: the owner starts and stops it with `start-cuetrack.cmd` and `stop-cuetrack.cmd` in the repository root (PostgreSQL plus the server with `--watch`, through `tools/dev/start-local.ps1`). No autostart, by the owner's choice. After changing server code nothing is needed (`--watch` restarts it); tell the owner to run `start-cuetrack.cmd` if the server is not running.
Task grid (ADR-0026, `stage/m4-task-grid`): `ct-grid` is a generic grid for any entity type at `/projects/:project/:type` and `/data/:type`, on one realtime WebSocket per tab (`lib/realtime.js`, reconnect with `since`), rows by key in `lib/live-view.js` (records fetched by id only around the viewport, deltas never refetched, new rows at the end until re-sorted), windowed rendering (table on desktop, cards below 40rem), link names cached by (type, id) (`lib/links.js`), search box, filter builder with nested all/any groups, relative dates and "Me" (`ct-filter-dialog.js`), sort by header, column chooser (kept in the browser), status and choice cells edited in place with the record version. The server serves the shared package's pure modules to the browser at `/shared/` with types stripped, so the filter builder uses the shared `OPERATORS_BY_TYPE`. Project page `/projects/:id` lists the project's types; the start page links projects and studio-wide types. Admin panel (`stage/m4-admin`): `/admin/:section` with tabs for entity types (add, edit name, plural, description, name field, search, base and new-project defaults, retire and restore), a type's fields at `/admin/types/:type` (add in two steps with settings per field type: choices, status list, link targets, decimals, currency, fps; edit; reorder; retire and restore), status lists (add, edit statuses with label, color, hidden, order), users (add, edit name, password, production record for "Me", administrator, active), groups (add, members; new `GET /api/admin/groups` and `cuetrack groups list`), roles (add and edit with rules as JSON, assign to a user or group studio-wide or in one project, remove assignments). Dialog forms live in `lib/form.js`; server validation details are shown after the translated message so an administrator sees what to fix. Navigation (`stage/m4-nav`): `ct-nav` lists the start page, my projects (the current one opened to its entity types), studio-wide types, and the admin panel; it is a sidebar from 64rem and a drawer behind a Menu button below that (`<dialog>`, closes on navigation, Escape, or a tap outside). Plain numbers are shown without thousands separators (frames: 1001). Backlog in Cuetrack (ADR-0027, `stage/backlog-notes`): the owner files notes in the project "Cuetrack" on the local server; sessions work them with `docs/backlog.md` (or the `backlog` skill) as the non-admin user `claude`, whose API key is in `deploy/data/claude-api-key` (created by `node tools/dev/setup-backlog.mjs`). Notes have statuses (`note_status`: open, in_progress, done, closed) and threads (`reply_to`) in the starter schema. Screens: `/projects/:id/notes` (live list, status filter, new note) and `/projects/:id/notes/:note` (status, live replies, reply with an optional status change in one transaction). `start-cuetrack.cmd` now dumps the local database first (`tools/dev/backup-local.ps1`, newest 30 in `%LOCALAPPDATA%\Cuetrackackups`). On the local server: project "Cuetrack" (id 3), the owner's person record "Alexey Borzykh" linked to `admin`, user `claude` with person "Claude"; the loop was checked end to end with a test note, which was then deleted. Demo data on the owner's local server: `templates/production-schema.json` imported, projects "Northern Lights" and "Paper Harbor" with people, steps, sequences, shots, assets, and 47 tasks; the admin is a member of both.

## Done

- Stage 0 and M1 are in `main` (PRs #1-#10): test runner (ADR-0004), 10M-record generator and benchmarks (`docs/benchmarks/`), storage decision (ADR-0001), install / backup / restore / move scripts tested in CI (ADR-0005), filter language (ADR-0006), data core with journal (ADR-0007), HTTP API (`docs/API.md`), schema export and import, background field storage moves (ADR-0008), GitHub Codespaces setup (`.devcontainer/`).
- M2 (ADR-0009), `apps/server/src/auth` and `apps/server/src/api/auth-routes.ts`:
  - accounts outside the editable schema, scrypt password hashes, sessions (HttpOnly cookie or Bearer) and API keys stored as hashes, login rate limits;
  - groups, roles with rules (entity type, operations, row condition in the filter language with `{ "me": true }`, field lists), assigned system-wide or per project, compiled per user and cached by version;
  - enforcement inside `queryRecords`, `countRecords`, `groupCounts`, and `applyBatch`, including every link-path hop; hidden records look missing; returned records and conflict details carry only visible fields;
  - administration routes for users, groups, roles; schema changes are admin-only;
  - `install.sh` creates the first administrator and prints the password once; `API_TOKEN` is gone.
- M3 (ADR-0010), `apps/server/src/realtime/hub.ts`: WebSocket views at `/api/ws` (protocol in `docs/API.md`). A view starts with its ordered ids from one snapshot together with the journal position; journal events become upserts and removes decided in memory with the shared evaluator (or in SQL for filters through links, which also follow changes of the linked records), filtered by the reader's permissions and stripped to visible fields; catch-up with `since`, `reload` after more than 10,000 events or permission and schema changes. Load test: 500 subscribers, a change reaches all affected ones in 20 ms p95 (`docs/benchmarks/2026-10-27-m3.md`).

- Agent spike (ADR-0011), `apps/agent`: Node.js daemon with an SQLite cache (`node:sqlite`), syncs configured views through the realtime WebSocket with per-view journal positions, catches up after restarts, serves `/records`, `/views`, `/status` on localhost behind a local token with browser and DNS-rebinding protection. A task opens from the cache in 2.6 ms p95 (budget 200 ms).
- Fix found by the agent: link fields keep all their targets in a user's view of the schema, so `{ "me": true }` works even when the user cannot see the linked type (for example Person).
- CLI (ADR-0012), `apps/cli`: `cuetrack` manages sign-in, API keys, schema (types, fields, status lists, filterable jobs, export, import), users, groups, roles, records (query with paging, get, history, count, group, create, update, delete, restore, batch), and live changes (`watch`, JSON lines). JSON output, stable exit codes, credentials from `cuetrack login` or `CUETRACK_SERVER` / `CUETRACK_TOKEN`. New server capabilities get a CLI command in the same pull request (AGENTS.md).

- Database connections cut by PostgreSQL (restart, failover) no longer crash the server: pools handle the error and reconnect. This was also the rare test failure seen earlier.

- Files and media (ADR-0013): disk storage adapter, resumable chunked uploads with SHA-256, file fields, signed expiring media URLs with byte ranges (issued only through permission checks), and `apps/worker`: a pg-boss media worker with ffmpeg that makes a fast-start web MP4, a poster, and a 60-frame scrub sprite for videos, and WebP web and thumbnail versions for images (EXR, DPX, TIFF, PNG). Separate `worker` Compose service with ffmpeg in its image. CLI: `cuetrack upload`, `cuetrack files show`.

- Agent launch and Blender add-on (ADR-0014): the agent starts configured programs with the task context in their environment (`POST /launch`) and streams cache changes as server-sent events (`GET /events`); `integrations/blender/cuetrack` is a sidebar panel that reads the task and redraws on live changes. Its client is plain Python, unit-tested in CI and exercised end to end by the agent test.
- HTTPS deploy (ADR-0005 amendment): `install.sh --domain example.com` enables a Caddy reverse proxy with automatic certificates; `TRUST_PROXY` and `COOKIE_SECURE` are set for it.
- Upload limits and original retention (ADR-0015): server settings table edited by administrators (`/api/settings`, `cuetrack settings`), journaled as `_settings` events. Per-file size limit, daily upload volume and number of unfinished uploads per person (`/api/uploads/limits`, `cuetrack files limits`); fair queue order between uploaders; ffmpeg at low CPU priority; files past a size or duration ceiling are kept without previews. Originals are kept by default; in `delete` mode the worker removes originals of processed videos and images after a delay (other files are never deleted).
- Path templates and publishing (ADR-0016), the studio's alternative to ShotGrid Toolkit:
  - `packages/shared/src/paths`: one template engine for the server, agent, CLI, and browser. Tokens are schema fields (`{shot.code}`) and typed keys (`{version}` padded, `{frame}` with `####`), with `[optional]` sections, `@template` references, and roots per Windows/macOS/Linux. It builds paths, lists folders to create, and reads any path back into template values. No path cache: building a path takes 4 µs and reading one back 6 µs.
  - Pipeline configuration as data: a studio document plus per-project overrides, versioned, validated against the schema, journaled (`_pipeline`), editable through `/api/pipeline` and `cuetrack pipeline`. A project can be pinned to a studio version (`base`) so its paths stay stable in production. Starter configuration: `templates/pipeline-default.json`.
  - `/api/paths/resolve` builds every template for a record's context (task → shot → sequence → project, as the reader may see it); `/api/paths/parse` reads a file path back into records and finds the task.
  - Publishing: the publish record type is an ordinary entity type chosen in the configuration (`published_file` in the starter schema). `/api/publishes/plan` gives the next version without races; files are copied without overwriting, then registered (`/api/publishes`). Sequences (`####`) are supported.
  - On artists' machines (`@cuetrack/shared/node`): `cuetrack folders|workfile|publish`, the agent's `/folders`, `/workfile`, `/publish`, and Blender buttons "Create Folders", "Save New Version", "Publish".
- Bulk edits and undo (ADR-0017): `/api/bulk/update` sets values or computes them from current ones (`add` to numbers and dates, `append`/`remove` list items) on up to 5,000 records chosen by ids or filter, all or nothing under the user's permissions, as one journal transaction; `expectedCount` guards against a changed selection. `/api/undo` reverts any journal transaction with per-field conflict detection (partial mode, redo by undoing the undo). 2,000 records in 1.8 s. CLI: `cuetrack bulk`, `cuetrack undo`.
- Project software (ADR-0018): the configuration's `software` section lists the programs a project uses (allowed version prefixes, args, env, studio install locations). The agent detects installs from a catalog of standard locations (Blender, Maya, Houdini, Nuke, Krita, Photoshop, After Effects, Substance 3D Painter, Unreal, Resolve) on all three systems, lists them per project (`GET /software?project=ID`), and starts the newest allowed version in project or task context (`POST /launch`).
- Schema management (ADR-0019): types and fields are edited, reordered, retired and restored (data kept); choices and statuses are extended, relabelled, recoloured, hidden (never removed); unique fields; projects switch project-scoped types on or off, base (core) types always on; per-type search settings (searchable, display field). New field types: email, color, currency, timecode, multi_enum, image; number decimals.
- Filters (ADR-0006 amendment): relative dates (in the last / next N units, calendar periods) in the reader's time zone, link type conditions, a multi-word search node usable inside groups.
- Linked columns (ADR-0020): fields up the links and summaries down (count, sum, breakdown, list, latest; pivots via a filter), permission-aware, refreshed with `/api/columns` after `columns_stale` notices.
- Saved views, global search with per-type exclusion, activity feed (ADR-0021).
- Project members (ADR-0022): membership separate from roles, `{ "myProjects": true }` in role rules and filters, `GET /api/me/projects`, members API with project roles, copying a project's pipeline override, entity type switches and team to a new project. CLI: `cuetrack projects`.
- Notifications (ADR-0023): admin rules (`link_added`, `mention`, `watch_field`) as data, defaults in `templates/notification-rules.json` (load with `cuetrack notifications import-rules`); personal follows and mutes; a journal-following notifier, exactly once across server processes, permission-checked when written and when read; unread count pushed over the realtime socket. CLI: `cuetrack notifications`, `cuetrack follow`.
- Storage adapters (ADR-0024): uploads staged on the server disk, processed there, then moved to `STORAGE` (`disk`, `s3`, `gdrive`). S3-compatible adapter with hand-written SigV4 (no SDK), streamed multipart for large files, media served by redirect to presigned URLs; Google Drive adapter with a narrow `drive.file` OAuth token. Setup guide: `docs/storage.md`. CLI: `cuetrack storage status|check|move|gdrive-auth`. CI runs the S3 adapter against a real S3-compatible server (SeaweedFS).
- Starter production schema: `templates/production-schema.json` (projects, people, pipeline steps, episodes, sequences, assets, shots, tasks, versions, notes, with ShotGrid-like status lists). Load it with `cuetrack schema import templates/production-schema.json`; a test keeps it importable. The frontend can use it as realistic demo data.

## Next steps

Frontend, in a fresh session:

1. The owner's answer on UI priorities: build a simple but working prototype of everything first (sign-in, task grid, admin panel). The polished design comes later, informed by the prototype. No mockups yet. The prototype should also cover the server features built since:
   - admin settings for ADR-0015 (limits, "delete originals" with a warning that previews cannot be remade after that);
   - bulk edit (ADR-0017): select rows in a grid, a dialog to set or shift fields, "N records will change" from `expectedCount`, and an Undo action with the returned `tx`;
   - pipeline configuration (ADR-0016): roots, keys, templates, publish type, software; project overrides and pinning; a path preview for a chosen task;
   - publishes in the task view (records of the publish type, with paths per OS);
   - schema editor (ADR-0019): types, fields, choices and statuses, field order, retire and restore, unique, per-project type switches, search settings;
   - grid features: the filter builder with nested groups and relative dates, the search box (search node), linked columns and summaries (ADR-0020), saved views personal and shared (ADR-0021);
   - global search box, and the activity feed on project and record pages (ADR-0021);
   - project start page from `GET /api/me/projects`, project members screen, "new project from…" (ADR-0022);
   - storage screen: default storage, files and bytes per storage, "check", "move files" (ADR-0024);
   - notification bell with the unread count from the socket, inbox, follow button on records, mute settings, admin rule editor (ADR-0023).
2. Done: i18n layer, web client shell, sign-in page (ADR-0025). Open `http://localhost:3000/` with the server running. New pages are `ct-*` elements in `apps/web/src/components`, added to `ROUTES` in `ct-app.js` and defined in `main.js`; every string goes into `locales/en.json`.
3. Next: a language switch only when a second language is added (the layer picks the browser's language today).
4. Task grid: done (ADR-0026). Left in this stage: IndexedDB cache (records and view ids per view with `seq`, render from cache, then subscribe with `since`), live link names, editing other field types and a record page, row selection for bulk edit, saved views, linked columns. Video thumbnails scrub on hover with the `scrub` sprite (`extra` holds the tile layout); play the `web` rendition.
5. Admin panel (M4): done for entity types, fields, status lists, users, groups, roles. Left: a rule builder instead of JSON for roles, the `filterable` switch with job progress for existing fields, per-project type switches, project members screen, the ADR-0015 settings, pipeline, storage and notification rule screens.
6. Journal audit view filtered by the reader's permissions (small, server part of M2).
6a. Work the owner's backlog first (`docs/backlog.md`). Web prototype, next screens in order: a record page (all fields, edit any field type, history, activity), row selection with bulk edit and undo in the grid, saved views, the IndexedDB cache, then the remaining admin screens listed in item 5 and the notification bell. "My projects" in the navigation is loaded once per session; refresh it on membership changes (realtime) when the members screen exists.
7. Desktop app window (with or after the web prototype): the project's software icons from the agent's `GET /software?project=ID`, launch at project or task level through `POST /launch`, the user's tasks from the agent cache. Shell choice still open (Electron or Tauri, see Open items).

Technical items left for later:

- Notifications: email delivery, digests, rules over link paths ("notes on my tasks"), groups as recipients (ADR-0023 consequences).
- Run `deploy/install.sh --domain ...` (free option for tests: Oracle Cloud Always Free VM, files in Cloudflare R2 via `STORAGE=s3`, see `docs/storage.md`) on a real rented server once a provider is chosen.
- Storage settings in the admin panel (today: `.env`, ADR-0024); an optional copy-out backup of cloud storage.
- EXR and other linear images are converted without color management (no linear-to-sRGB); add an OCIO-aware step when color-accurate review is needed.
- Optional GIF preview for places that cannot use the scrub sprite (chat, email).
- Paths: warn in the admin panel when a field used in templates changes on a record that already has folders or publishes, and later a "move" tool that renames folders with the record (ADR-0016 consequences). Optionally create folders automatically when shots or assets are created.
- Software catalog: add programs studios ask for; versions not visible in install paths are detected without a version.
- Bulk edits above 5,000 records would need a set-based path that keeps the journal and permission guarantees (ADR-0017).
- Optimizations noted by benchmarks: composite indexes for common filter + group pairs on huge projects, set-based batch path for bulk imports, full-text search for common words.
- Web client: measure the first-load size and request count against the budgets once the grid exists; add a bundler only if needed (ADR-0025).
- Linter: `tsc --strict` with `checkJs` is the only static check for now; add a linter only if review keeps finding style issues.

## Decisions made

- Working name: Cuetrack (alternatives: Reelboard, Shotpilot). Name availability not checked.
- Stack: TypeScript on Node.js (server, worker, shared, agent), Fastify, `ws`, PostgreSQL, pg-boss, Docker Compose. Web client in vanilla JavaScript with JSDoc `checkJs`.
- Tests: `node:test` + Node type stripping (ADR-0004). Erasable TypeScript only (no `enum`, no constructor parameter properties), `.ts` extensions in relative imports. Database tests create a fresh database per file; they skip locally without `DATABASE_URL` and fail in CI without it.
- Data storage (ADR-0001): table per entity type, JSONB for ordinary fields, typed columns for `filterable` fields.
- Deploy and backup (ADR-0005): Bash scripts plus Compose; no S3 service until media.
- Filter language (ADR-0006): JSON tree, explicit null semantics, `not` pushed down in SQL.
- Data core (ADR-0007): forward-only migrations, metadata tables, single batch write path, journal `seq` from a counter row so commit order equals `seq` order.
- Field storage changes (ADR-0008): background copy, short switch transaction with journal catch-up, cleanup.
- Realtime (ADR-0010): ids-only views over WebSocket, snapshot plus journal position for a consistent start, in-memory membership with the shared evaluator.
- Users and permissions (ADR-0009): accounts separate from the schema, scrypt, hashed tokens, union-only roles with filter-language row conditions, enforcement in the query and write layer.
- Development on a local machine, with easy move to a rented server.
- File storage through adapters: server disk and Google Drive in MVP; Dropbox, MEGA and others later.
- First software integration: Blender (Python add-on talking to the agent).
- UI language: English first, strings in translation files from day one.
- Distribution: for the owner's studio and other studios by contract or subscription; closed source; model to be decided.
- Media player and transcoding are after MVP.
- Expected load: about 100 records per day for the studio, planned with headroom for 500 per day; refine from a real ShotGrid studio.

## Open items

- Rented server: provider and size. The benchmark ran fine on 4 vCPU / 15 GB with 10M records; a smaller server is likely enough for one studio, to be checked on the VPS.
- Text search: common-word substring search on very large projects is slow (about 300 ms); revisit with full-text search.
- Group-by on one filterable field filtered by another, on projects above about 500k records, exceeds the budget (446 ms at 1.33M tasks); composite indexes if it ever matters.
- Name and domain availability.
- Agent shell: Electron or Tauri (a background process is enough for MVP).
- Distribution and licensing model.

## Notes for the next session

- In the cloud sandbox, Docker needs `dockerd` started by hand, Docker Hub rate-limits pulls (use `mirror.gcr.io/library/...` and retag), and image builds need the sandbox CA. None of this applies to GitHub CI or a normal machine.
- Local PostgreSQL 16 for tests: `initdb -U cuetrack --auth=trust` into `/var/tmp/cuetrack-pg` (as the postgres user), start it with `pg_ctl`, then `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres npm test`. After a sandbox restart the server has to be started again. Python tests: `python3 -m unittest discover -s integrations/blender/tests`.
- The owner's Windows PC is the main development machine (no Docker): PostgreSQL 17 runs from `%LOCALAPPDATA%ProgramsPostgreSQL-17` with data in `%LOCALAPPDATA%Cuetrackpgdata` (README, "Without Docker"). After a reboot start it with `pg_ctl ... -w start`. The full suite passes there with `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres npm test` (455 pass, 2 skipped). In Git Bash on Windows, pass non-ASCII SQL to `psql` through a file, not on the command line.
- Reaching the owner's codespace from their Windows PC: `gh codespace ssh` with Git Bash's ssh fails ("exit status 3840"). Use `gh codespace ssh --config -c <name> > cfg`, then Windows OpenSSH: `/c/Windows/System32/OpenSSH/ssh.exe -F cfg -o BatchMode=yes cs.<name>.main '<command>'`. SSH sessions do not get the Compose environment; take `DATABASE_URL` and friends from `/proc/1/environ`. `gh codespace list` names the codespace.
- Merging several open branches: each adds lines to `apps/cli/src/cli.ts` (usage text and the command switch) and `docs/STATUS.md`; keep both sides and run the CLI tests.
