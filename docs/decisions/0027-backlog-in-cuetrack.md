# ADR-0027: The project backlog lives in Cuetrack as notes

- Status: accepted
- Date: 2026-10-28

## Context

The owner wants to use Cuetrack for its own development: they file each wish or bug as a note on their phone or PC, Claude Code sessions work through the open notes like a backlog, reply on each note with what changed and mark it done, and the owner closes it after checking (or opens it again with a reply). This needs note statuses and threads, an author for the agent's replies, a notes screen, a written loop for agent sessions, and protection of the local database, which now holds real data.

## Options considered

1. **A separate backlog type** (`backlog_item`): clean, but a second kind of discussion next to notes, and studios would never use it.
2. **Notes from the starter schema, extended as data**: a `note_status` status list and two fields on `note` (`status`, `reply_to` for threads). Studios get statuses and threads on notes too, which ShotGrid lacks (its notes have no workflow state and replies are a separate, non-configurable object).
3. **Agent identity**: the owner's admin account (simple, but replies would look like the owner's and the agent would be an administrator) versus **a separate non-admin user `claude`** with its own person record and a role limited to notes in the backlog project.

## Decision

- Option 2. `templates/production-schema.json` gains `note_status` (open, in_progress, done, closed) and `note.status`, `note.reply_to` (link to `note`); `cuetrack schema import` adds them to existing installs because import only adds. A note without `reply_to` is a topic; replies point at it. Replies carry no status.
- The notes screen (`/projects/:id/notes`) works on the `note` type and its fields `subject`, `body`, `author`, `about`, `status`, `reply_to`, which come from the starter schema; the keys are in one module (`apps/web/src/lib/notes.js`). If a studio removes or renames them, the screen says so and the generic grid still shows notes. Moving these keys into the server settings is possible later without changing the screen.
- New topics start as `open`; the screen lists open, in progress and done by default, closed on request, newest first, live through the realtime view like the grid.
- Option 3 for identity: `tools/dev/setup-backlog.mjs` (idempotent) creates the project "Cuetrack", links the owner's person record to `admin`, creates the user `claude` with a person record "Claude", a project role `backlog_agent` (view, create, edit notes; view the project) and a studio role `people_reader`, and keeps `claude`'s API key in `deploy/data/claude-api-key` (git-ignored). Sessions call the `cuetrack` CLI with `CUETRACK_TOKEN` set to that key, so they can only touch notes of that project.
- Status rules for agents (`docs/backlog.md`): open → in_progress when starting, → done with a reply naming the change and the PR; agents never set closed and never reopen. This is a written rule: roles restrict which records and fields someone may edit, not which values a field may take, so the server does not stop `claude` from setting closed. Value rules per role are a possible later addition to ADR-0009.
- The local database is backed up with `pg_dump` on every `start-cuetrack.cmd` (`tools/dev/backup-local.ps1`, newest 30 kept in `%LOCALAPPDATA%\Cuetrack\backups`). Tests never use it: they create and drop their own databases through `DATABASE_URL=.../postgres`, and the local server's database is named `cuetrack`.

## Consequences

- Every studio gets note statuses and threads; existing installs get them with one schema import.
- The notes screen is the first screen bound to specific schema keys; this is recorded here and kept in one module.
- The agent's permissions are enforced by the server like anyone's (AGENTS.md rule 3): a leaked key reads and writes notes of one project, nothing else.
- Uploaded files of the local install are not in the dump; the backlog does not need them.
