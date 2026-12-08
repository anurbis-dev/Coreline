# Agent guide

Rules for every AI coding agent (Claude Code, Grok) and every human working in this repository. Claude Code reads this through `CLAUDE.md`.

## Project in one paragraph

Coreline is a multi-user production tracking system (a faster, realtime, fully configurable alternative to ShotGrid). Server, database, web client, and a desktop agent that runs locally and connects integrated software such as Blender. Read `docs/ARCHITECTURE.md` and `docs/STATUS.md` before changing anything.

## Working agreement

- **Talk to the owner in Russian.** Code, comments, commit messages, docs, and UI strings are in English.
- The owner is a solo developer who knows ShotGrid very well and does not want to review low-level infrastructure choices. Make technical decisions yourself, record them as ADRs, and ask the owner only about product goals, budget, and priorities.
- The owner wants their requests adjusted toward the technically sounder solution: when a request has a better technical form, build that and explain the change in a sentence or two.
- Do not copy a ShotGrid feature just because it exists there. Take what is good, rethink what is awkward, skip what is outdated. When unsure, ask.
- At the end of every session, update `docs/STATUS.md`: what was done, what is in progress, what is next. Agents do not remember previous sessions; this file and the ADRs are the project memory.

## Stack

- Server, worker, shared package, agent: TypeScript on Node.js (ES modules), Fastify, `ws`.
- Database: PostgreSQL. Background jobs: pg-boss. Files: behind a storage adapter layer (server disk and Google Drive in MVP; an S3-compatible service is added with media, see ADR-0005).
- Web client: vanilla JavaScript (ES modules), Web Components, IndexedDB. Types checked with JSDoc and `checkJs`. No UI framework.
- Deploy: Docker Compose, same for a local machine and a rented server.
- Keep dependencies minimal. Adding a dependency needs a one-line reason in the PR, and its license must allow closed-source commercial use.

## Non-negotiable rules

1. **Schema is data.** Entity types, fields, statuses, roles, layouts live in metadata tables and are edited from the admin panel. Never hardcode a business entity in code paths that should be generic. Entity types have a stable internal key separate from the display name.
2. **Every change writes an event** to the journal in the same database transaction as the change.
3. **Permissions are enforced on the server**, in the query layer, on every path: REST, WebSocket, agent sync. A field the user cannot see must never appear in any response, event, or cache.
4. **One filter language.** It lives in `packages/shared`, compiles to SQL on the server, and is evaluated in JavaScript on clients and in the agent. Both implementations must pass the same test cases.
5. **Realtime means deltas.** Clients subscribe to a view and apply changes by key. No full refetch and no page reload to show a change.
6. **Respect the performance budgets** in `docs/ARCHITECTURE.md`. A change that makes a budget worse needs a written reason.
7. **All UI strings go through the i18n layer** (English is the primary language). No hardcoded user-facing text.
8. **Mobile and touch are first-class.** Every client feature must work on a phone-sized screen.
9. **Storage is behind adapters.** The database holds file references and path templates, never assumes a specific storage.
10. **UI states are honest and visible.** Every client change follows `docs/ui-states.md`: an error only when confirmed (waiting is "Connecting…", not "Offline"), long operations stay visible to the end, every state of a view is designed.

## How to work on a task

1. Restate the task with an acceptance criterion and the tests that prove it. If the task is architectural, write an ADR first (`docs/decisions/`, copy `0000-template.md`).
2. Keep tasks small, one concern per branch. Branch names: `stage/<id>-<topic>`, for example `stage/m1-field-types`.
3. Write tests with the code. Run `npm run typecheck` and `npm test` before finishing.
4. Commit messages: Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).
5. Open a pull request, review its whole diff yourself in a separate pass (for example `/code-review` in Claude Code), fix what it finds, and merge once CI is green. No second agent or owner review is required.
6. A new server capability gets a `coreline` CLI command in the same pull request (ADR-0012).
7. Update `docs/STATUS.md`.

## Safety

- Never commit secrets. `.env` is git-ignored; `.env.example` holds placeholders only.
- Migrations must be tested on a copy of a populated database and must have a backup step before running on real data.
- Do not delete or rewrite journal events.
