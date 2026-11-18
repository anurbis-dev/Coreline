# ADR-0031: Per-project field switches

- Status: accepted
- Date: 2026-11-17

## Context

ADR-0019 gave project-scoped entity types a switch per project: one studio-wide schema, each project uses the types it needs. Studios need the same for fields. A studio-wide field such as "Stereo eye" on shots matters to the two stereo shows and is noise in the other twenty: an extra column in every grid, an extra input in every form, and a value people fill in by mistake. ShotGrid does this with a field's "Visible in projects" / "Hide in all projects except" setting.

Constraints:

- Cross-project views, saved views and filters must keep working: a field that exists in one project and not in another is still the same field.
- Permissions are a separate concern (ADR-0009). What a user may see is decided there; this decision is about what a project uses.
- Every change is a schema event in the same transaction (rule 2), so open views reload.

## Options considered

1. **Omit switched-off fields from `GET /api/schema?project=ID`.** Clients cannot draw what they do not get, but a grid with a saved column, a saved view filter, or a linked column on that field breaks or silently loses it, and an administrator cannot see which fields are off.
2. **Mark them (`enabled: false`) and refuse writes in that project.** Clients hide them from grids, column choosers, and forms; anything that names the field explicitly (a view, a filter, a script) keeps working; the server keeps the data consistent.
3. **Treat a switch as a permission.** Mixes two concerns: a hidden-by-permission field must never reach the client (rule 3), while a field a project does not use is harmless to read. It would also make values disappear from cross-project reports.

## Decision

Option 2.

### Where it lives

- `fields.project_default` (boolean, default true): whether the field is used in projects that did not switch it. Existing fields stay used everywhere.
- `project_fields (project_id, entity_type, field, enabled)` overrides it per project, like `project_entity_types`.
- Only fields of project-scoped types are switched. Global types (and the project type) are the same in every project; switching their fields, or setting `projectDefault` on them, is refused.

### Always used

Some fields are used in every project whatever the switches say, because the system or other settings depend on them:

| Reason (`alwaysOn`) | Fields |
| --- | --- |
| `builtin` | `id`, `project`, `created_at`, `updated_at` |
| `required` | required fields: a create in a project without the field could never succeed |
| `display` | the type's display field as resolved (set, or the default name / code / first text field): search, pickers and link names need it |
| `thumbnail` | fields the type's thumbnail sources name: `{ field }`, `{ link }`, the first link of `{ path }`, and `via` and `field` of a `{ latest }` source (on that other type) |
| `publish` | `path`, `template`, and `version_number` of every type a project may publish to (ADR-0016): the publish type of the latest studio pipeline configuration, of each project's latest override, and of the studio version an override is pinned to; every publish record is written with them |

This is computed when the schema loads, not stored, so a stored switch on a field that is always used is simply ignored. Every pipeline configuration save (and the pipeline copy of copy-settings) moves `meta_version` in its transaction without a `_schema` event (it journals its own `_pipeline` event), so servers reload their cached schema and a type that just became a publish type can be published to at once, even if a project had switched one of these fields off before. Switching such a field off, or setting its `projectDefault` to false with `PATCH`, is refused with the reason ("shot.code is always used: it is the display field"). Creating a field that is required and has `projectDefault: false` is accepted, because schema exports of a field made required later carry both; it is inert while the field is required. When a field becomes always used later (it is made required, or becomes the display field), it is used everywhere at once; its stored switches stay in the table and apply again if it stops being always used. Built-in fields cannot be switched at all (they have no row in `fields`).

### What a switch does

It is a presentation and data-entry switch, not a permission:

- `GET /api/schema` gives every field of a project-scoped type `projectDefault` and `alwaysOn` (the reason code above, or null). With `?project=ID` each such field also has `enabled` and `enabledOverride` (the switch set for that project, null when it follows the default or is always used). Fields are marked, not omitted, so saved columns, view filters and linked columns that name a field do not break.
- **Writes are refused** in a project where the field is off: a create, or an update of a record in that project (or moving to it), that names the field in `fields` or `compute` fails with `field "stereo_eye": not used in project 5`. An explicit `null` is refused too: the rule is "this project does not write this field", which is easy to explain and to check. Moving a record into such a project keeps its stored value.
- **Defaults (ADR-0030) are not applied** for a field that is off in the record's project.
- **Computed changes** (`compute`, ADR-0017) on such a field are refused too, also when the stored value is empty and nothing would change.
- **Publishing** leaves out the optional publish fields (name, root, publish type, size, checksum, frame range, description, task and entity links) that are off in the project; the ones it needs are always used (above).
- **Reads are unchanged.** Stored values stay and are returned by queries, records, history, and columns like any other value (subject to permissions). Filters and sorts on the field keep working, so cross-project views and reports see the data.
- **Undo** of a transaction that set such a field reports it as a conflict ("not used in project P"), like a field changed again since; `partial` undoes the rest. The project checked is the one the record will be in: its earlier project when the undo moves it back, otherwise its current one (also when its project changed again since and the move is not undone).

### API and CLI

- `PUT /api/projects/:id/fields` `{ fields: { "shot.stereo_eye": true | false | null } }`: flat `type.field` keys, the same spelling as the CLI and journal; `null` goes back to the field's default. Answers with the schema for that project.
- `POST /api/schema/entity-types/:type/fields` and `PATCH .../fields/:field` take `projectDefault`.
- `POST /api/projects/:id/copy-settings` copies field switches with the entity type switches and answers `{ pipeline, entityTypes, fields, members }`; one schema event when either kind of switch changed rows on the target (also when only the target's old rows were dropped).
- Schema export carries `projectDefault: false`; import applies it to new fields. Like defaults, it is not a conflict on an existing field.
- CLI: `cuetrack schema project-fields PROJECT_ID [--set type.field=on|off|default ...]` (without `--set` it prints the project's schema), `schema update-field ... --project-default true|false`, `schema add-field ... --project-default false`.

### Journal

`setProjectFields` writes a `_schema` event `{ project_fields: [null, { project, "shot.stereo_eye": false }] }` and bumps `meta_version` in the same transaction; servers reload their cached schema and clients reload theirs.

### Web client

- Admin panel, project settings: a "Fields" block below "Entity types" lists, per project-scoped type enabled in the project, the fields that can be switched, with the same three-state control (default / on / off); always-used fields are not listed.
- The field dialog has "Shown in new projects by default" for fields of project-scoped types.
- The grid and its column chooser leave out fields that are off in the current project (a saved column choice just skips them); the notes screens do not write a switched-off author or "about" field.

## Consequences

- A studio can keep one schema for all shows and still give each show a short, relevant set of columns.
- Clients must honour `enabled` on fields as they do on types; a client that ignores it shows the field and gets a clear error when writing it.
- Not done: per-project labels, order, or required-ness of fields (ShotGrid has none of these either); per-project choices of a status list; switching fields of global types.
