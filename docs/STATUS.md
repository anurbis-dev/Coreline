# Status

Last updated: 2026-10-27

## Current stage

Stage 0 (preparation): not started. The repository skeleton and documents were created from the planning session.

## Decisions made

- Working name: Cuetrack (alternatives: Reelboard, Shotpilot). Name availability not checked.
- Stack: TypeScript on Node.js (server, worker, shared, agent), Fastify, `ws`, PostgreSQL, pg-boss, S3-compatible storage (MinIO in dev), Docker Compose. Web client in vanilla JavaScript with JSDoc `checkJs`.
- Data storage ADR-001 (JSONB per entity type with expression indexes) is proposed and must be confirmed by a 10M-record benchmark.
- Development on a local machine, with easy move to a rented server.
- File storage through adapters: server disk and Google Drive in MVP; Dropbox, MEGA and others later.
- First software integration: Blender (Python add-on talking to the agent).
- UI language: English first, strings in translation files from day one.
- Distribution: for the owner's studio and other studios by contract or subscription; closed source; model to be decided.
- Media player and transcoding are after MVP.
- Expected load: about 100 records per day for the studio, planned with headroom for 500 per day; refine from a real ShotGrid studio.

## Next steps

1. Create the GitHub repository and push this skeleton.
2. Stage 0: test data generator, ADR-001 benchmark, install script verified on a test VPS, CI checks (add a test runner and linter).
3. Set up remote access to Claude Code and Grok from the phone.

## Open items

- Minimum specification for a rented server (decide after the Stage 0 benchmark).
- Name and domain availability.
- Agent shell: Electron or Tauri (a background process is enough for MVP).
- Distribution and licensing model.
