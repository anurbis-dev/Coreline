# Coreline

> Working name. Renaming later is a project-wide search and replace.

A multi-user production tracking system in the spirit of ShotGrid / Flow Production Tracking, built to be faster, realtime, and fully configurable from an admin panel without code.

**Status:** pre-MVP. Planning is complete, Stage 0 has not started. See [docs/STATUS.md](docs/STATUS.md).

## What it is

- **Schema as data.** Entity types, fields, status lists, roles and page layouts are stored as data and edited in the admin panel, no deploys.
- **Event journal.** Every change is written to an append-only journal with a monotonic number. Realtime, caching, agent sync and audit are built on it.
- **Realtime by deltas.** Clients subscribe to a view and receive only the changes. No page refreshes.
- **Fast everywhere.** Local cache in the browser and in the desktop agent, so opening a task inside Blender does not wait for a network round trip.
- **Desktop agent.** A local mini-server that launches integrated software, keeps modules updated, and links the database with real project files.

## Repository layout

```
apps/server     API, WebSocket gateway, permissions, migrations
apps/worker     background jobs (later: media transcoding)
apps/web        web client
apps/agent      desktop agent (local mini-server), Deck's background service
apps/deck       Coreline Deck, the tray app: sign in, connected programs, projects, launch software (ADR-0049)
apps/cli        coreline command-line tool (manages everything through the API)
clients/python  coreline_api, the Python client library for pipeline scripts (ADR-0105)
integrations/   plugins for integrated software (Blender add-on)
packages/shared schema types, filter language, protocol, validators
deploy/         Docker Compose and install scripts
docs/           architecture, roadmap, status, decision records (ADR)
tools/          test data generator, benchmarks
```

## Getting started (development)

Requirements: Node.js 22.18 or newer (runs TypeScript directly), Docker.

```bash
cp .env.example .env
npm install
docker compose -f deploy/docker-compose.dev.yml up -d
npm run typecheck
npm test
```

Without Docker (the owner's Windows machine): PostgreSQL 17 binaries in `%LOCALAPPDATA%\Programs\PostgreSQL-17`, data in `%LOCALAPPDATA%\Coreline\pgdata` (`%LOCALAPPDATA%\Cuetrack` on a machine set up before the rename: the scripts below keep using that folder until it is renamed with everything stopped, `tools/dev/local-data.ps1`; builtin `C.UTF-8` locale, trust auth on localhost, no Windows service). Start it with `pg_ctl -D %LOCALAPPDATA%\Coreline\pgdata -l %LOCALAPPDATA%\Coreline\postgres.log -w start`, set `DATABASE_URL=postgres://cuetrack@localhost:5432/cuetrack` in `.env` (the database and its user keep the name from before the rename, ADR-0035), and run the server with `node --env-file=.env apps/server/src/index.ts` (`.claude/launch.json` has it as `coreline-server`). Tests: `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres npm test`. The local administrator's password is in `deploy/data/admin-password`.

Double-click `start-coreline.cmd` in the repository root to start both in the background (PostgreSQL if needed, then the server with `--watch` so changes appear on reload; logs in `%LOCALAPPDATA%\Coreline\server.log`) and open http://localhost:3000; `stop-coreline.cmd` stops the server and PostgreSQL. Both call `tools\dev\start-local.ps1` (`-Stop` to stop). On the first start on a machine the script creates the database and the `admin` user (its password goes to `deploy/data/admin-password`), and the server sets up the starter schema, roles and departments (ADR-0044), and it reruns `npm install` when the checkout was moved and the workspace links point at the old folder.

Double-click `start-deck.cmd` to run Coreline Deck from the sources: it starts the local server if needed (as above), installs Electron on the first run, and starts Deck in the tray; sign in with `http://127.0.0.1:3000`. Running it again opens Deck's window. It calls `tools\dev\start-deck.ps1` (`-NoServer` to start Deck only).

## Try it in GitHub Codespaces

In the repository on GitHub: **Code -> Codespaces -> Create codespace on main**. The codespace installs dependencies, starts PostgreSQL and the server, and forwards port 3000 (sign in as `admin`; the password is in `.devcontainer/admin-password`). Run `npm test` in its terminal to run all tests against its database. Files stay on the codespace's disk unless you add Codespaces secrets for Cloudflare R2 or another S3-compatible service, see [docs/storage.md](docs/storage.md#in-github-codespaces).

## Documentation

- [AGENTS.md](AGENTS.md): rules for AI coding agents (Claude Code, Grok) and humans
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/ROADMAP.md](docs/ROADMAP.md)
- [docs/STATUS.md](docs/STATUS.md)
- [docs/decisions/](docs/decisions/): architecture decision records
- [deploy/README.md](deploy/README.md): install on a server, backup, restore, move
- [apps/cli/README.md](apps/cli/README.md): the `coreline` command-line tool
- [clients/python/README.md](clients/python/README.md): `coreline_api`, the Python client library

## License

Proprietary, all rights reserved. The distribution model (own use, per-studio contracts or subscriptions) is not finalized.
