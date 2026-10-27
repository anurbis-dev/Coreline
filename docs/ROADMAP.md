# Roadmap

Sizes: S is a few days, M is 1-2 weeks, L is 2-4 weeks, XL is 4-8 weeks. Total MVP estimate: roughly 17 to 33 weeks for one developer working with two AI agents. Rough; refined after Stage 0 and M1.

Order: Stage 0, M1, M2, M3, agent spike, CLI, M4, M5, M6, M7.

## MVP definition

A working tracker for a small studio: an admin builds the schema without code, people work in a fast realtime interface on desktop and mobile, permissions restrict access, and the desktop agent shows task data inside Blender from a local cache.

Out of MVP: media player and transcoding, computed fields, webhooks, reports, email notifications, SSO and 2FA, a free-form layout builder, plugins beyond Blender.

## Stage 0. Preparation (M)

- Monorepo, CI, Docker Compose for development.
- ARCHITECTURE.md, AGENTS.md / CLAUDE.md, ADR template.
- Test data generator (10M records, 500 users) and a benchmark for ADR-001 (JSONB with expression indexes).
- Install script and data archive verified on a test VPS.
- **Done when:** ADR-001 is decided by measurement, CI is green, the install and move scenario works.

## M1. Schema and data core (L)

- Metadata, field types, status lists, stable keys.
- CRUD and batch operations in one transaction, soft delete, record version.
- Filter language, sorting, cursor pagination, grouping with counts.
- Schema changes without downtime, automatic indexes for filterable fields.
- Migrations and schema versioning (foundation for central updates).
- **Done when:** operations at 10M records meet the budgets, adding a field takes seconds and does not block writes, one test set gives identical filter results in SQL and in JS.

## M2. Users and permissions (M)

- Users, groups, sessions, API keys, argon2 password hashes.
- Roles and rules: entity, field, scope (system or project), row filter.
- Permission checks in the query layer, compiled permissions in memory.
- Audit from the event journal.
- **Done when:** the permission matrix test (role x entity x field x operation) passes and a hidden field appears in no API response.

## M3. Event journal and realtime (L)

- `events` table with `seq`, written in the same transaction.
- WebSocket gateway: auth, subscriptions (type + filter + fields), permission-filtered deltas.
- Catch-up after `seq` N, "reload the view" on a large gap.
- Conflicts by `version`, 409 response.
- **Done when:** a change reaches another client in under 300 ms on one network, a client catches up after a dropped connection without a reload, a load test with 500 subscribers passes.

## Agent spike (S)

A minimal agent that syncs by `seq`, keeps a local cache, and serves a record over localhost. Verifies the main advantage over ShotGrid before the full UI exists.

## CLI (M)

A `cuetrack` command-line tool that manages the whole system through the HTTP API: sign-in and API keys, schema (types, fields, status lists, filterable flag, export and import), users, groups, roles, records (query, get, create, update, delete, batch, history), and live changes as a stream. JSON in and out with stable exit codes, so scripts, the desktop agent, and AI coding agents can drive Cuetrack without a UI.
- **Done when:** every server capability that exists has a CLI command, outputs are machine-readable, and an end-to-end test builds a schema, users, and roles and reads data back with the CLI only.

## M4. Admin panel (L)

- Entities and fields: create, order, required, unique, filterable.
- Status lists, users, groups, roles and rules with a clear permission matrix and "view as user X".
- Projects and members.
- Schema export and import as JSON.
- Storage connections (server disk, Google Drive in MVP) through adapters.
- **Done when:** from an empty database an admin builds a Project / Episode / Shot / Task / Version schema without code and moves it to another server as one file.

## M5. Web client: shell and grid (XL)

- Shell: navigation, projects, search, mobile adaptation, i18n layer (English primary).
- Client store: normalized cache in IndexedDB, subscriptions, optimistic updates.
- Universal grid: virtualization, pinned columns, per-type inline editing, filters, sorting, grouping, totals, bulk edit, saved views (personal and shared).
- Entity page: fields, links, change feed from the journal, notes.
- **Done when:** performance budgets hold, touch, scroll and field editing work on a phone, changes from others highlight in place without a full re-render.

## M6. Layouts and blocks (L)

- A layout is a tree with draggable splitters; blocks: grid, field card, notes, event feed, related records.
- Admin defines default layouts per entity type and role; users override within allowed limits.
- Separate layouts per device class; on narrow screens panels become tabs.
- **Done when:** a user rearranges a task page independently on laptop and phone, and resets to the admin layout with one button.

## M7. Tasks, pipeline, agent v0 (L)

- "Production" schema template: Project, Episode, Asset, Shot, Pipeline Step, Task, Version, Note, Person.
- My tasks, assignments, due dates, statuses.
- Agent v0: login, local cache, sync by `seq`, localhost API, task context, software launch with project environment.
- Blender add-on (Python): shows task context and updates in realtime.
- **Done when:** opening a task inside Blender from cache meets the budget, and a status change in the browser appears in Blender with no user action.

## After MVP

1. **Media and review:** upload with resume, transcoding worker, proxies and thumbnails (built early at the owner's request: ADR-0013), Version with media, the existing web player adapted, annotations, frame-linked notes, playlists, version compare, image sequences.
2. **Software integrations:** link database to project files (path templates), publishing, module updates, more DCC plugins, scripting SDK with batching and cache.
3. **Central updates:** server releases as images with migrations and rollback, stable and beta channels, signed agent and module updates, version compatibility checks.
4. **Extensions:** computed fields, webhooks with guaranteed delivery, reports, notifications, SSO and 2FA, more UI languages, scheduled backups.
5. **Scale:** read replicas, Redis fan-out, CDN and regional storage, monitoring and alerts.
