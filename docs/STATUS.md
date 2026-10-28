# Status

Last updated: 2026-10-27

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
Project software, detection by the agent, launching in project or task context (ADR-0018): on `stage/m7-software`.
The technical part planned for this phase is finished. Frontend (M4/M5) starts in a fresh session, per the owner: see "Next steps".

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
- Starter production schema: `templates/production-schema.json` (projects, people, pipeline steps, episodes, sequences, assets, shots, tasks, versions, notes, with ShotGrid-like status lists). Load it with `cuetrack schema import templates/production-schema.json`; a test keeps it importable. The frontend can use it as realistic demo data.

## Next steps

Frontend, in a fresh session:

1. The owner's answer on UI priorities: build a simple but working prototype of everything first (sign-in, task grid, admin panel). The polished design comes later, informed by the prototype. No mockups yet. Include the admin settings screen for ADR-0015 (limits, "delete originals" with a warning that previews cannot be remade after that).
2. i18n layer (English first, strings in translation files) and the web client shell in `apps/web`: vanilla JS ES modules, Web Components, JSDoc with `checkJs`, served by the server; responsive from the first screen (phone-sized screens are first-class).
3. Sign-in page on the existing cookie session API (`docs/API.md`).
4. Task grid on a realtime view (`/api/ws`): columns from the schema, filters in the shared filter language, delta updates by key, IndexedDB cache. Video thumbnails scrub on hover with the `scrub` sprite (`extra` holds the tile layout); play the `web` rendition.
5. Admin panel (M4): entity types, fields, status lists, users, groups, roles, on top of the existing admin routes.
6. Journal audit view filtered by the reader's permissions (small, server part of M2).

Technical items left for later:

- Run `deploy/install.sh --domain ...` on a real rented server once a provider is chosen.
- Google Drive storage adapter (needs OAuth and an admin settings screen, so it goes with M4).
- EXR and other linear images are converted without color management (no linear-to-sRGB); add an OCIO-aware step when color-accurate review is needed.
- Optional GIF preview for places that cannot use the scrub sprite (chat, email).
- Optimizations noted by benchmarks: composite indexes for common filter + group pairs on huge projects, set-based batch path for bulk imports, full-text search for common words.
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
- Local PostgreSQL 16 for tests: `initdb` into `/var/tmp/cuetrack-pg`, then `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres npm test`.
