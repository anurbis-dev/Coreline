# ADR-0016: Path templates, pipeline configuration, and publishing

- Status: accepted
- Date: 2026-10-27
- Extended by: ADR-0051 (the effective configuration of a project is called "project configuration"; admin screen for its software), ADR-0108 (editor help: tokens from the schema, schema checks while typing, publish-use warnings)

## Context

The owner wants a link between the database and the studio's files, like ShotGrid Toolkit, but designed for this system. It must be fast and flexible to configure. It defines the folder structure for the project schema and the naming of every file. ROADMAP M7 lists "link database to project files (path templates), publishing".

What Toolkit gets right:

- templates with typed keys (`{Shot}`, `{version}`), so a path can be built from a context and read back into one;
- roots per operating system;
- the idea of a published file as a record.

What makes Toolkit slow or awkward:

- configuration spread over many YAML files, copied per project and edited by hand;
- a separate folder "schema" tree that must agree with the templates;
- the path cache, a local SQLite copy of folder-to-entity mappings that has to sync with the server and goes stale;
- the bootstrap time;
- the Python-only engine;
- templates named after hardcoded entity types.

Constraints from this project:

- Configuration is data, edited from the admin panel (rule 1).
- Every change is journaled (rule 2).
- Permissions are enforced on the server (rule 3).
- One implementation is shared by the server, agent, CLI, and browsers, as with the filter language (rule 4).
- The server usually cannot see studio storage; artists' machines (agent, CLI, DCC) can.

## Options considered

1. **Port Toolkit's model** (YAML files, schema tree, path cache). Familiar to the owner, but it brings back the problems above.
2. **Store resolved paths on records** (each shot remembers its folder). Renames are safe, but every record needs a write when templates change, and the paths drift from the configuration.
3. **Compute paths from templates every time; one configuration document per scope.** No cache to sync. Renaming a code that already has folders on disk needs care (see consequences).

## Decision

Option 3.

### Templates (`packages/shared/src/paths`)

**Tokens.** A template is a path relative to a named root.

- `{type.field}`: a plain field of the nearest record of that entity type in the context. Text, number, enum, status, or date fields are allowed, plus `{type.id}`.
- `{key}`: a free key (`version`, `name`, `ext`, `frame`, ...).
- `:upper` and `:lower` change the case of a value.

**Free keys** are typed:

- `int`, with zero padding;
- `str`, with a pattern, a list of choices, or a default;
- `frame`, which is a number when given and a `####` or `%04d` placeholder otherwise, so a template can name a whole image sequence.

**Structure.**

- `[_{name}]` is an optional section, dropped when its tokens have no value.
- `@other/...` at the start reuses another template's path, so the folder tree is written once.
- Templates of kind `folder` are the folder structure. No separate schema tree.

**One engine, three operations:**

- `relative` / `absolute` build a path from values. Absolute paths use the root for Windows, macOS, or Linux.
- `folders` lists every directory a template needs, from the root down.
- `match` reads a full path from any of the three systems back into a template and its values, most specific template first. A token that appears twice must have the same value both times.

**Safety.** Every value put into a path must be letters, digits, `_`, `-`, or `.` (no separators, no `..`, no leading dot). Unsafe values are refused, never silently changed, because a silently changed name could not be read back.

**Speed** (Node 22, the studio starter config):

- compiling: 4 ms;
- building a path: 4 µs;
- reading a path back against all 13 templates: 6 µs.

### Context

**Collecting records.** A context is the nearest record of each entity type reachable from a starting record through single link fields, breadth first. For example: task → shot, step, project → sequence → episode.

- Multi links are not followed.
- Depth is limited to 5.
- The server and the agent use the same code (`collectContext`), each with its own record loader.
- On the server the loader goes through the permission layer. A field the reader may not see gives no value, and templates that need it are simply not offered.

**Generic, not hardcoded.** Templates name entity types by their stable keys, never by code paths. A studio with episodes, or with "level" instead of "sequence", writes different templates and needs no code change.

### Configuration storage

**One JSON document per scope:**

- the studio default (project `null`);
- an optional override per project. Entries replace the studio's roots, keys, or templates, and `null` removes one.

The project's effective configuration is the studio document merged with its override.

**Versions.**

- Documents are stored as new versions, never updated in place, so the history of the configuration is kept.
- Each save is validated against the current schema.
- Each save writes a `_pipeline` journal event in the same transaction.

**Access.**

- Administrators edit the configuration.
- Every signed-in user can read the effective configuration of projects they can see, because artists' machines need it.
- Import and export use the same document format as `templates/pipeline-default.json`.

### Pinning a project

A project override may set `base` to a studio configuration version. The project then builds on that version, not the latest one, so a project in production keeps its paths while the studio configuration moves on (what Toolkit gets by copying configurations per project, without the copies).

- Studio saves are not checked against pinned projects.
- Removing `base` moves the project to the latest studio version, after validation.
- `cuetrack pipeline pin --project ID [--version N|latest]` does this from the command line.

### API (server)

- `GET/PUT /api/pipeline` and `GET/PUT /api/pipeline/projects/:id`: the studio document and project overrides. Writes are admin-only.
- `GET /api/pipeline/projects/:id/effective`: the merged configuration.
- `POST /api/paths/resolve { type, id, values?, os? }`:
  - collects the context of a record;
  - returns the token values and every template that can be built, with relative and absolute paths;
  - permission-checked.
- `POST /api/paths/parse { path, project }`:
  - matches a path;
  - finds the records named by its values (by field value within the project, permission-checked);
  - returns template, values, and records. This is how a dropped file finds its task.

### Publishing

- **The publish type is chosen by the studio, not built in.** The configuration's `publish.entityType` names an ordinary entity type, for example `published_file` in `templates/production-schema.json`.
  - It must have these fields: `path` (text), `template` (text), `version_number` (number).
  - It may have: `name`, `root`, `publish_type`, `size`, `sha256`, `frame_range`, `description`, plus the links `task` and `entity`. Each link is set to the nearest context record whose type it accepts.
  - The configuration is validated against these rules.
  
  A built-in type was considered and rejected. Its links would need targets (task, shot) that exist only in the studio's schema, and rule 1 keeps business entities out of code. Because publishes are ordinary records, permissions, realtime, history, the CLI, and the agent cache work on them with no extra code.
- **`POST /api/publishes/plan`** returns the next version and its path. Nothing is written.
  - "The same thing" is the same template and the same values except `version` and `frame`. So different names or different shots count separately.
  - Existing versions are found by path prefix and read back with the template.
  - Deleted publishes, and publishes the reader cannot see, still count, so a version number is never reused.
- **`POST /api/publishes`** records a publish whose files are in place.
  - It is serialized per "thing" by an advisory lock.
  - A version that is not above the latest is refused (409, with the next free version).
  - The record is written through `applyBatch`, so it is journaled and the writer needs create permission on the publish type.
- **Copying is done where the files are.** `cuetrack publish FILE --task ID --template KEY` and the agent `POST /publish`:
  1. ask the server for the path and version;
  2. copy the file (or sequence) into place, failing if the target exists;
  3. register it with size and SHA-256.
  
  The record is created after the copy succeeds, so a published file in the database always exists on disk.
- **Work files are not records.** Their next version is found on disk: the highest version among existing files that fit the template with the same values, plus one.
- **Folders, work files, and publishing on the artist's machine** (`@cuetrack/shared/node`), used by both:
  - the CLI: `cuetrack folders`, `workfile`, `publish`;
  - the agent's local API: `POST /folders`, `/workfile`, `/publish`.
  
  The Blender add-on calls the agent through "Create Folders", "Save New Version", and "Publish". Its template keys are set in the add-on preferences.
- **Configuration on artists' machines.** The plan, and `resolve` with `includeConfig`, include the effective configuration, so clients can name every frame of a sequence. Artists who may see a task but not its project record still get it.

## Consequences

- No path cache, no bootstrap: a path is a function of the configuration and the record, available instantly in the browser, the agent, and the CLI.
- Renaming a code that already names folders on disk breaks the link to those folders. The admin panel should warn when a field used in templates changes on a record that has publishes. A later "move" tool can rename the folders with the record.
- Matching a path to records relies on the template fields being unique within a project (shot codes, step codes). Ambiguous matches are reported, not guessed.
- The configuration is validated against the schema on save. Removing a field used by a template is not blocked yet. Templates that need it stop resolving and are reported by validation the next time the configuration is saved.
