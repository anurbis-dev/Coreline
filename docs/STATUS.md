# Status

Last updated: 2026-10-27

## Current stage

Stage 0 (preparation): done, except running the install on a real rented VPS.
M1 (schema and data core): in progress. Data core, filter language, and queries are built; HTTP API, background field promotion, and the M1 benchmark are next.

## Open pull requests (merge in this order)

Each PR is stacked on the previous ones; after a base merges, the next PR's diff shrinks to its own changes.

1. #1 `ccr-8e766ebe-z38ydi`: skeleton, `node:test` runner (ADR-0004).
2. #2 `stage/s0-benchmark`: test data generator and storage benchmark; ADR-0001 decided.
3. #3 `stage/s0-install`: install, backup, restore, end-to-end move test in CI (ADR-0005); server `/health`.
4. #4 `stage/m1-filter-language`: filter language (ADR-0006).
5. #5 `stage/m1-data-core` (contains #2-#4 merged): migrations, metadata, write path with journal, queries (ADR-0007).
6. `stage/m1-http-api`: HTTP API with a bearer token until M2 (`docs/API.md`).

## Done

- Test runner: built-in `node:test` with native type stripping, no extra dependencies (ADR-0004).
- `tools/bench`: 10M-record generator (about 4 minutes) and storage benchmark. Results in `docs/benchmarks/2026-10-27-adr-0001.md`.
- ADR-0001 decided by measurement: JSONB for ordinary fields, real typed columns for `filterable` fields (group-by counts on JSONB missed the budget; on columns they meet it).
- `deploy/`: `install.sh` (generated secrets, build, start, health check; backs up before updating an existing instance), `backup.sh`, `restore.sh` (safety backup first). `tools/e2e/install-move-restore.sh` runs the full move scenario; CI runs it on every pull request.
- MinIO removed (images no longer published); S3 returns with media (ADR-0005).
- Filter language: validator and JavaScript evaluator in `packages/shared`, SQL compiler in `apps/server/src/filter`. 64 shared cases pass in JavaScript and in PostgreSQL with both storage kinds.
- Data core (ADR-0007), `apps/server/src`:
  - `db/migrate.ts`: forward-only SQL migrations in `apps/server/migrations`, run at server start and by `npm run migrate -w @cuetrack/server`.
  - `meta/meta.ts`: entity types (create their tables), fields (filterable ones get typed columns and concurrent indexes), status lists, built-in `project` type, `meta_version`, schema events.
  - `data/write.ts`: `applyBatch` is the only write path: create, update, delete, restore in one transaction, value validation (`packages/shared/src/values.ts`), link checks, expected versions (conflicts), refs between operations, journal events with gap-free `seq` in commit order.
  - `data/query.ts`: filtered queries, sorting, keyset pagination, counts, group counts.
- HTTP API (`apps/server/src/api`, `docs/API.md`): schema, batch writes (409 on conflicts), queries, counts, group counts. Protected by `API_TOKEN` from `deploy/.env` until M2.

## Next steps

1. M1: background job to change a field's `filterable` flag on existing data (add column, batched move, concurrent index, vacuum), resumable.
2. M1: benchmark the real write path and queries on the 10M dataset through `applyBatch` and `queryRecords`, including the counter-row serialization.
3. M1: schema export and import as JSON (also needed for M4).
4. Run `deploy/install.sh` on a real rented VPS once a provider is chosen.
5. Linter: decide whether `tsc --strict` is enough or ESLint is worth the dependency.

## Decisions made

- Working name: Cuetrack (alternatives: Reelboard, Shotpilot). Name availability not checked.
- Stack: TypeScript on Node.js (server, worker, shared, agent), Fastify, `ws`, PostgreSQL, pg-boss, Docker Compose. Web client in vanilla JavaScript with JSDoc `checkJs`.
- Tests: `node:test` + Node type stripping (ADR-0004). Erasable TypeScript only (no `enum`, no constructor parameter properties), `.ts` extensions in relative imports. Database tests create a fresh database per file; they skip locally without `DATABASE_URL` and fail in CI without it.
- Data storage (ADR-0001): table per entity type, JSONB for ordinary fields, typed columns for `filterable` fields.
- Deploy and backup (ADR-0005): Bash scripts plus Compose; no S3 service until media.
- Filter language (ADR-0006): JSON tree, explicit null semantics, `not` pushed down in SQL.
- Data core (ADR-0007): forward-only migrations, metadata tables, single batch write path, journal `seq` from a counter row so commit order equals `seq` order.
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
- Name and domain availability.
- Agent shell: Electron or Tauri (a background process is enough for MVP).
- Distribution and licensing model.

## Notes for the next session

- In the cloud sandbox, Docker needs `dockerd` started by hand, Docker Hub rate-limits pulls (use `mirror.gcr.io/library/...` and retag), and image builds need the sandbox CA. None of this applies to GitHub CI or a normal machine.
- Local PostgreSQL 16 for tests: `initdb` into `/var/tmp/cuetrack-pg`, then `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres npm test`.
