# Status

Last updated: 2026-10-27

## Current stage

Stage 0 (preparation): done except the real-VPS check. M1 (schema and data core): started.

Done:
- Skeleton pushed to GitHub (`anurbis-dev/cuetrack`).
- Test runner: built-in `node:test` with native type stripping, no extra dependencies (ADR-0004). `npm test` runs in CI; smoke tests in `packages/shared` and `apps/server`.

- Filter language (ADR-0006, branch `stage/m1-filter-language`): validator and JavaScript evaluator in `packages/shared`, SQL compiler in `apps/server/src/filter`. 64 shared cases pass in JavaScript and in PostgreSQL, with fields in JSONB and in real columns. CI runs PostgreSQL 17 for these tests.

## Decisions made

- Working name: Cuetrack (alternatives: Reelboard, Shotpilot). Name availability not checked.
- Stack: TypeScript on Node.js (server, worker, shared, agent), Fastify, `ws`, PostgreSQL, pg-boss, S3-compatible storage (MinIO in dev), Docker Compose. Web client in vanilla JavaScript with JSDoc `checkJs`.
- Filter language: JSON tree, explicit null semantics, `not` pushed down in SQL (ADR-0006).
- Tests: `node:test` + Node type stripping (ADR-0004). Erasable TypeScript only, `.ts` extensions in relative imports.
- Data storage ADR-001 (JSONB per entity type with expression indexes) is proposed and must be confirmed by a 10M-record benchmark.
- Development on a local machine, with easy move to a rented server.
- File storage through adapters: server disk and Google Drive in MVP; Dropbox, MEGA and others later.
- First software integration: Blender (Python add-on talking to the agent).
- UI language: English first, strings in translation files from day one.
- Distribution: for the owner's studio and other studios by contract or subscription; closed source; model to be decided.
- Media player and transcoding are after MVP.
- Expected load: about 100 records per day for the studio, planned with headroom for 500 per day; refine from a real ShotGrid studio.

## Next steps

1. Stage 0: test data generator (10M records, 500 users) and the ADR-001 benchmark against PostgreSQL.
2. Stage 0: install script and data archive verified on a test VPS.
3. Linter: decide whether `tsc --strict` is enough or ESLint is worth the dependency.
3. Set up remote access to Claude Code and Grok from the phone.

## Open items

- Minimum specification for a rented server (decide after the Stage 0 benchmark).
- Name and domain availability.
- Agent shell: Electron or Tauri (a background process is enough for MVP).
- Distribution and licensing model.
