# Status

Last updated: 2026-10-27

## Current stage

Stage 0: done, except running the install on a real rented server (none chosen yet; GitHub Codespaces covers trying the system).
M1 (schema and data core): done and merged.
M2 (users and permissions): built on `stage/m2-auth`, pull request open.

## Done

- Stage 0 and M1 are in `main` (PRs #1-#10): test runner (ADR-0004), 10M-record generator and benchmarks (`docs/benchmarks/`), storage decision (ADR-0001), install / backup / restore / move scripts tested in CI (ADR-0005), filter language (ADR-0006), data core with journal (ADR-0007), HTTP API (`docs/API.md`), schema export and import, background field storage moves (ADR-0008), GitHub Codespaces setup (`.devcontainer/`).
- M2 (ADR-0009), `apps/server/src/auth` and `apps/server/src/api/auth-routes.ts`:
  - accounts outside the editable schema, scrypt password hashes, sessions (HttpOnly cookie or Bearer) and API keys stored as hashes, login rate limits;
  - groups, roles with rules (entity type, operations, row condition in the filter language with `{ "me": true }`, field lists), assigned system-wide or per project, compiled per user and cached by version;
  - enforcement inside `queryRecords`, `countRecords`, `groupCounts`, and `applyBatch`, including every link-path hop; hidden records look missing; returned records and conflict details carry only visible fields;
  - administration routes for users, groups, roles; schema changes are admin-only;
  - `install.sh` creates the first administrator and prints the password once; `API_TOKEN` is gone.

## Next steps

1. M3 (event journal and realtime): ADR first. WebSocket gateway, subscriptions (type + filter + fields), permission-filtered deltas, catch-up after `seq` N, "reload the view" on a large gap, 409 conflicts already exist.
2. Audit view of the journal filtered by the reader's permissions (part of M2 in the roadmap, small).
3. Agent spike after M3.
4. Run `deploy/install.sh` on a real rented server once a provider is chosen; add HTTPS (reverse proxy) instructions with it.
5. Later optimizations noted by benchmarks: composite indexes for common filter + group pairs on huge projects, set-based batch path for bulk imports, full-text search for common words.

## Decisions made

- Working name: Cuetrack (alternatives: Reelboard, Shotpilot). Name availability not checked.
- Stack: TypeScript on Node.js (server, worker, shared, agent), Fastify, `ws`, PostgreSQL, pg-boss, Docker Compose. Web client in vanilla JavaScript with JSDoc `checkJs`.
- Tests: `node:test` + Node type stripping (ADR-0004). Erasable TypeScript only (no `enum`, no constructor parameter properties), `.ts` extensions in relative imports. Database tests create a fresh database per file; they skip locally without `DATABASE_URL` and fail in CI without it.
- Data storage (ADR-0001): table per entity type, JSONB for ordinary fields, typed columns for `filterable` fields.
- Deploy and backup (ADR-0005): Bash scripts plus Compose; no S3 service until media.
- Filter language (ADR-0006): JSON tree, explicit null semantics, `not` pushed down in SQL.
- Data core (ADR-0007): forward-only migrations, metadata tables, single batch write path, journal `seq` from a counter row so commit order equals `seq` order.
- Field storage changes (ADR-0008): background copy, short switch transaction with journal catch-up, cleanup.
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
