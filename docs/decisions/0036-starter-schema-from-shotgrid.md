# ADR-0036: Starter schema additions from ShotGrid

- Status: accepted
- Date: 2026-11-25

## Context

`templates/production-schema.json` is the starter schema a new server imports (`coreline schema import`). It covered projects, people, steps, episodes, sequences, assets, shots, tasks, versions, notes and published files, but lacked things a ShotGrid studio uses every day: playlists for dailies, editorial handles and cut order on shots, frame ranges on versions, task dependencies and reviewers, a status on sequences, and time logs.

The template is also how running servers get new starter fields, so every addition has to pass schema import (`apps/server/src/meta/transfer.ts`), which only adds:

- An existing status list whose ordered keys differ, or an existing field whose `type`, `filterable` or `settings` (apart from `default`) differ, is a conflict, and one conflict blocks the whole import. So no status is added to an existing list, no choice to an existing enum, and no target to an existing link (`note.about` cannot gain `playlist`, `version.entity` cannot gain `sequence`).
- Properties of existing types (label, thumbnail sources, projectScoped) are never updated; thumbnail sources apply only to new types, and new types are created without the automatic thumbnail field, so the document lists it.
- Keys match `^[a-z][a-z0-9_]{0,39}$` and must not be reserved (`id`, `project`, `created_at`, `updated_at`, `created_by`, `updated_by`, `version`, `data`, `deleted_at`).
- Fields of global types (project, person, step) cannot take `projectDefault`.
- `createField` places a field at the end of its type, so new fields go at the end of each `fields` array; fresh and upgraded servers then have the same field order.

## Options considered

1. **Copy ShotGrid's default schema wholesale.** Familiar, but brings reverse links, computed fields, per-user state, client review and editorial import that Coreline either covers differently or does not have yet.
2. **Add only what review, scheduling and editorial need now (priority A), plus cheap, clearly useful fields (priority B); leave optional ones (priority C) to admins.**
3. **Playlists through a connection entity** (ShotGrid's `PlaylistVersionConnection` with `sg_sort_order`) **versus an ordered `multi_entity`.**
4. **Task dependencies as a `task_dependency` entity** (ShotGrid's `TaskDependency` with offset and type) **versus a link list on task.**

## Decision

Option 2. Whether a field is filterable is permanent through the template: changing it later is an import conflict, so each choice below is deliberate. Added to the template (all optional unless noted, appended at the end of each type):

- **New status list** `playlist_status`: open, in_progress ("In review"), closed. Its own list, so editing note statuses never changes playlists.
- **New type `playlist`** (project-scoped, on in new projects, searchable): `thumbnail`, `code` (required, the display field), `status` (default `open`), `date` (datetime), `versions` (multi_entity of versions), `owner` (default `{ me }`), `description`, `tags`. Thumbnail source: its own `thumbnail` field.
- **New type `time_log`** (project-scoped, **off in new projects**, not searchable): `task` (required), `person` (required, default `{ me }`), `date` (required, default `{ today }`), `duration` (required, seconds), `description` (single-line text, the display field; it is optional, so a log without one shows no name). Logged time per task is a summary column (ADR-0020: `time_log` via `task`, sum of `duration`), not a field.
- **shot**: `head_in`, `tail_out` (number, like `cut_in` / `cut_out`), `cut_order` (whole number).
- **sequence**: `status` (shot_status, default `wtg`), `tags`.
- **asset**: `parents` (multi_entity of assets; sub-assets are the reverse, a record-page tab).
- **task**: `upstream_tasks` ("Depends on", multi_entity of tasks), `reviewers` (multi_entity of people), `tags`.
- **version**: `first_frame`, `last_frame` (whole numbers, both filterable like `shot.cut_in` / `cut_out`), `fps` (3 decimals, overrides the file's rate, not filterable), `version_number` (whole number; the same key as on published_file, but published_file's has no `decimals` setting, and the two are separate fields), `tags`.
- **note**: `playlist` (link to playlist; a separate field because `about` cannot gain targets), `cc` (multi_entity of people), `note_type` (enum internal / client, **no default**, because replies are notes too).
- **published_file**: `review_version` ("Review version", a link to the Version reviewed; `version` is a reserved key, and the label differs from `version_number`'s "Version"). No publish field (`PUBLISH_FIELDS`) is touched, and publishing does not fill it yet.
- **project**: `fps` (3 decimals; global type, so no `projectDefault`).

**Playlists are an ordered `multi_entity` of versions, not a connection entity.** A multi_entity keeps list order and drops duplicates (up to 1,000 links), which is all a playlist order needs, and the version page gets a "Playlists" tab from the reverse link. Per-item data (ShotGrid's "reason for review"), locking, client shares and viewed / unviewed state are left out; a connection type can be added later if per-item fields are needed.

**Task dependencies are links on task (`upstream_tasks`), not a `task_dependency` entity.** ShotGrid's connection carries an offset and a dependency type that only a scheduler uses, and Coreline has no scheduler yet. A link list gives the grid column, filters (`upstream_tasks contains X`) and the downstream tab (a linked tab via `upstream_tasks`) now. A lag-aware connection type can be added later without retyping anything.

**Left out, priority C:** `shot.parent_shots`, `asset.episodes`, `task.milestone`, `version.pixel_aspect`, `version.has_slate`, `version.flagged`, `published_file.upstream_files`, `project.color`, `project.project_type`, `step.applies_to`, `step.description`. They are optional, and several are traps: checkboxes write `false` into every create, and an enum or multi_enum (`project_type`, `applies_to`) that an admin later extends makes the next template import conflict. An admin can add any of them.

**Skipped ShotGrid groups:** system fields and accounts (created/updated, logins, permission sets, groups), every reverse link (covered by linked columns and record-page tabs, ADR-0020), computed fields (cut / working durations, `smart_*`, frame_range; they wait for computed fields), media fields (covered by file / image fields and worker renditions), path fields (covered by the pipeline configuration, ADR-0016), per-user state (favorites, viewed flags, pinned), empty ShotGrid enums (`sg_shot_type` and the like: an enum needs values and extending it later blocks re-import; tags cover them), and out-of-scope areas (client review, Cut / CutItem, Booking, Delivery, studio-specific types). A Department entity is not added: `person.department` already covers it.

## Consequences

- A fresh server gets playlists in every project; time logs are switched on per project. On an upgraded server `playlist` is a new type with `projectDefault` true, so it appears in every existing project too, the backlog project included; time logs stay off.
- `note.playlist` is separate from `note.about`, so the notes screens that write and list notes by `about` (the project notes list, its "new note" form) do not cover playlists. The record page does: it hangs notes on `about` when `about` can point at the type, otherwise on the one other single note link that can (`note.playlist` for playlists), so a playlist page has the activity feed with its notes and a composer that fills `playlist` (follow-up of 2026-11-26). The project notes list and the review stage still need a playlist-aware view.
- `note.cc`: people copied are told like addressees through a `link_added` rule `note_cc` in `templates/notification-rules.json` (follow-up of 2026-11-26; the rules engine already covered any person link field, so no engine change). An existing server adds just this rule with `coreline notifications rule-set note_cc --json '{"label":"A note copied to me","kind":"link_added","entityType":"note","field":"cc"}'` (running `import-rules` again would also overwrite rules an administrator edited).
- `time_log` records without a description show no name in link chips and pickers.
- Every new sequence now carries `status` (`wtg`) in its create journal changes.
- Self-links add record-page tabs labelled by the type: a task page gets a "Tasks" tab listing downstream tasks, and an asset page an "Assets" tab listing sub-assets. Labelling these from the field is a possible follow-up.
- A ShotGrid migration multiplies `duration` (minutes) by 60, since Coreline durations are seconds.
- `template.test.ts` imports a frozen copy of the pre-ADR-0036 template (`apps/server/src/meta/fixtures/production-schema-0035.json`), then the current template, and checks that there are no conflicts, that exactly these additions are planned, and that the result has the same types, settings and field order as a fresh import. A later template edit that conflicts with servers set up from the old template fails this test.
- **Upgrading a live server:** run `coreline schema import templates/production-schema.json --dry-run` first. Keys an admin already created by hand with other settings (likely `sequence.status`, `task.tags`, `version.tags`) are conflicts and block the whole import; rename or align them first. A **retired** type or field with one of the new keys passes the plan (export skips retired items) but fails half-way through the import, because the duplicate checks include retired rows, and import is not one transaction; restore or rename such items before importing. Defaults on fields that already exist are not changed by re-import; new fields are added. `tools/dev/setup-backlog.mjs` imports the template without a dry run, so the next backlog setup applies these additions on the owner's server; dry-run the CLI import there first.
