# Architecture (draft)

Status: draft, stage 0. Decisions marked **proposed** are confirmed by measurement in Stage 0 (see ADRs).

## Goals

A production tracking system that is faster than ShotGrid (especially inside integrated software), updates in realtime, and is configured entirely from an admin panel without code. Works on desktop and mobile browsers and inside software through a local desktop agent.

## Principles

1. Schema lives in data, changed from the admin panel without deploys.
2. The event journal is the foundation. Realtime, caching, agent sync, audit, and webhooks are built on it.
3. Permissions are enforced on the server in the query layer, never only in the UI.
4. Speed is a requirement with budgets that are checked automatically.
5. One filter language for the API, saved views, permissions, and realtime subscriptions.
6. Take only the good parts of ShotGrid.
7. Small vertical slices: every stage ends with working functionality.

## Components

| Component | Technology | Role |
|---|---|---|
| Server (`apps/server`) | TypeScript, Node.js, Fastify, `ws` | REST API, WebSocket gateway, permissions, migrations |
| Database | PostgreSQL | Metadata, entity data (JSONB), event journal, job queue |
| Worker (`apps/worker`) | Node.js, pg-boss, later ffmpeg | Background jobs, later media transcoding |
| File storage | Adapter layer: server disk, S3-compatible, cloud drives | Originals and web versions of files |
| Web client (`apps/web`) | Vanilla JS (ES modules), Web Components, IndexedDB | UI, local cache, realtime |
| Coreline Deck (`apps/deck` shell, `apps/agent` service) | Electron tray app; the agent runs as its child on Electron's own Node, with a localhost API and local cache (ADR-0047, ADR-0049) | Tray status, projects and software per project, local mini-server for plugins, module updates, file linking |
| Shared (`packages/shared`) | TypeScript | Schema types, filter language, protocol, validators |
| Blender add-on | Python | Thin client that talks to the agent over localhost |

## Data model

Metadata tables: `entity_types` (stable key plus display name), `fields` (data type, settings, flags `filterable`, `required`, `unique`), `status_lists`, `roles`, `rules`, `views`, `layouts`.

**ADR-0001 (accepted after the Stage 0 benchmark):** one table per entity type with system columns (`id`, `project_id`, `version`, `created_at`, `updated_at`, `deleted_at`) and a JSONB column. Fields flagged `filterable` live in real typed columns with indexes (needed for fast grouping and totals); all other fields live in JSONB. Changing the flag on an existing field is a non-blocking background migration. The query compiler reads each field's location from metadata.

Field types in the MVP: `text`, `longtext`, `number`, `percent`, `checkbox`, `date`, `datetime`, `duration`, `enum`, `status`, `url`, `tags`, `entity`, `multi_entity`, `file`.

A reference to an entity is a pair (type key, id). Deletion is soft and reversible.

## Event journal

Table `events`: `seq` (monotonic), time, author, entity type and id, operation, per-field changes (before and after), project. Written in the same transaction as the data change, so journal and data cannot diverge. The table is partitioned by time. A window of recent events is kept hot for catch-up; older events move to an archive and stay available for audit. Events are never rewritten or deleted.

## Realtime and sync

A subscription is an entity type plus a filter plus a set of fields. Clients receive deltas over WebSocket. For catch-up after a dropped connection, a tab returning to focus, or an agent start, a client asks "what changed after `seq` N". If the gap is too large, the server answers "reload the view" instead of sending a huge tail. Every event passes the permission check before it is sent, and fields without view permission are stripped.

## Permissions

Roles consist of rules: per entity type (view, create, edit, delete) and per field (view, edit; inherited from the entity by default). Scope is the whole system or a single project. A person can hold several roles; the result is the union of permissions. Conditional rules (for example "sees only assigned tasks") use the same filter language as views. Permissions are compiled and kept in memory, and are invalidated by events.

## Filter language

A JSON tree: `and` / `or`, operators (`is`, `is_not`, `in`, `contains`, `between`, greater / less, `is_null`), and paths through links (for example `task.entity.project`). The server compiles it to SQL; clients and the agent evaluate the same filter in JavaScript. This lets realtime decide locally whether a changed record belongs in an open view. Both implementations are tested against one shared set of cases in `packages/shared`.

## Caching

- Server: schema and compiled permissions in memory with a version number.
- Client and agent: normalized store keyed by (type, id) with a record version; views store only lists of ids. A page renders from cache first, then deltas are applied. In the web client today: views a page closed stay subscribed in memory for a while (ADR-0046), so a page opened again renders from them at once; the IndexedDB layer under them comes next.
- Agent: local database, synchronized by `seq`, serving the integrated software over localhost.

## Concurrent editing

Every record has a `version`. An update carries the expected version; on conflict the server returns 409 with the current value, and the client highlights the field that someone else changed.

## File storage

All files go through a storage adapter layer: server disk, S3-compatible (MinIO or any cloud), Google Drive, Dropbox, MEGA and others. Storage is connected and assigned to a project or file type from the admin panel. The database stores only references and path templates, so switching storage never breaks data. Web versions of media served to browsers stay on storage that supports streaming (server disk or S3); cloud drives are for working files and originals through the agent's local sync.

MVP adapters: server disk and Google Drive. Others are added one by one.

## Deployment and portability

Docker Compose from day one. Development runs on a local machine; moving to a rented server uses an install script plus a single archive of data (database and files). This path is verified on a test VPS in Stage 0.

## Desktop agent

A local daemon with a localhost API. It keeps a local cache synchronized by `seq`, launches software with project environment variables, and later updates modules and links the database with real project files. The web client acts on the workstation only through the server: the agent declares itself a Coreline Deck on its sync socket, and the server hands it the person's commands ("Open in", "Set as active task") and returns the answer (ADR-0050). Software plugins (first: Blender, a Python add-on) stay thin and talk to the agent, so logic lives in one place.

## Performance budgets (starting hypotheses, refined in Stage 0)

| Metric | Budget |
|---|---|
| Open a task from the agent's local cache | under 200 ms |
| First grid render from cache (100 rows) | under 300 ms |
| First grid render from server, cold start | under 800 ms |
| Grid scrolling at 100,000 rows | 60 fps on an average laptop, smooth on a phone |
| Filter on an indexed field at 10M records | under 150 ms server-side |
| Change delivered to another client, same region | under 300 ms |
| Catch-up after a dropped connection (up to 10,000 events) | under 2 s |
| Initial web client JavaScript | under 300 KB compressed |
| Write with 10 / 50 triggered automation rules (ADR-0087) | under +10 / +40 ms p50 over the same write without rules (measured +3.5 / +11 ms) |
| Automation cascade writing 500 records | under 500 ms (measured 32–37 ms) |
| Task status write with a converted status rollup (4 rules, ADR-0087) | within the 10-rule budget (measured +3.1–3.3 ms p50) |
| Undo of a task status write with a converted status rollup (settle pass, ADR-0087) | within the 10-rule budget (measured +1.1–3.0 ms p50 over the same undo without rules) |
| Webhook: first attempt after a matching event's commit (ADR-0091) | under 2 s p50 on an idle system (measured 13–15 ms of dispatch and send, plus up to 1 s of job polling in the worker) |
| Page of 100 rows with five row-local formula fields (ADR-0093) | under +5 ms over the page without them (measured +0.6 ms) |
| Filter or sort a whole type by a formula field, 100k tasks (ADR-0093) | under 150 ms server-side (measured 2–108 ms p50, 137 ms p95 at worst) |
| Row-local formula values in realtime deltas and catch-up (ADR-0093) | within the delivery and catch-up budgets (measured: delivery unchanged within noise, 12–18 ms p50 with five formulas for 500 clients; stamping 3.5–5.7 µs a record) |
| 3D poster and thumbnail in the media worker (ADR-0112) | under 2 s for a 20,000-triangle textured model on one core (measured 0.6–0.9 s for 576–15,452 triangles); a model is stopped after 180 s and gets no poster |
| 3D model on the client review site (ADR-0102) | no JavaScript added to the first load (the viewer loads with the first model); a model above 100 MB on a phone or tablet, 500 MB elsewhere, is refused before download with the sizes said; loading shows byte progress |
| Notes for a reader who may not view every review: the mirrored-note condition (ADR-0110), 100k notes, half mirrored | page of 100 under +5 ms, count or group count over all notes within 150 ms (measured +0.6–1.4 ms on a page; count +17–22 ms, group count +16–20 ms, 24–36 ms p50 in all) |
| Webhook dispatcher with 20 hooks (ADR-0091) | 2,000 events per second (measured 2,370–2,570 with 125,000 deliveries written; no cost on the write path) |

CI fails a build when a measured value worsens by more than 20%.

## Expected load (preliminary)

300 to 500 people in the studio. About 100 new records per day for the whole studio, planned with headroom for 500 per day (about 125,000 per year). Each record generates several journal events. Test datasets use 10M records as headroom for growth and additional studios. Numbers will be refined from a real ShotGrid studio.
