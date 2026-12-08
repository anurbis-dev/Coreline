# ADR-0058: Step columns, status rollups, and task templates

- Status: accepted
- Date: 2026-12-07

## Context

Stages 5 and 6 of `docs/plans/shotgrid-parity.md` (B2, B3) need three things from the server, and the Gantt panel of stage 10 (B4) needs a fourth:

- **Step columns (B2).** A shot or asset grid shows a column group per pipeline step (the task's status, assignees, due date), edits the task in place, and offers "create the task" in an empty cell. Today a page can show one task field per step through ADR-0020 pivots (`latest` with a step filter): one summary column per step and field, so 8 steps × 3 fields is 24 columns, over the limit of 20, and it gives no task id or version to edit with.
- **Status rollups (B2).** A shot's status suggested from its tasks ("3/5 final"), with an optional automation that writes it. No hidden writes by default.
- **Task templates (B3).** A set of tasks (name, step, bid, dependencies, other defaults), chosen per type and value (`asset_type = char` → "Character"), applied when a record is created or to selected records, as one batch with undo; applying again adds only the missing tasks.
- **Which fields mean what (B4).** The Gantt draws bars from two date fields and arrows from a dependency field; templates and step columns need the task's link, step and name fields.

Rule 1 applies throughout: tasks, steps, shots and templates are entity types of the schema, not code. Nothing below may name `task`, `step`, `entity`, `start`, `due` or `upstream_tasks` in code paths; those come from data. The one exception is the field list of the two template types, a fixed contract like the publish record's fields (ADR-0016): the setting names the template types, and those types must carry these fields.

## Options considered

1. **Hardcode the starter schema's task model** (task.entity, task.step, ...). Simple, but breaks rule 1 for every studio whose schema differs.
2. **A setting that names the task model's types and fields**, read by every feature that needs it, checked against the schema when saved; generic server pieces (columns, rollup rules, templates) that take those names as input.

## Decision

Option 2.

### The task model is a setting: `tasks.model`

A studio setting (ADR-0015), readable by every signed-in user through `GET /api/ui-settings` (screens are drawn from it, like `ui.projectNav`):

```json
{ "type": "task", "link": "entity", "step": "step", "name": "name", "status": "status",
  "start": "start", "end": "due", "dependencies": "upstream_tasks",
  "templates": { "type": "task_template", "itemType": "task_template_item" } }
```

- Every key but `type` may be null (a studio without steps has `"step": null`; without templates, `"templates": null`).
- Saving checks it against the schema: `link` is an entity link from the task type, `step` an entity link to one type, `name` a text field, `status` a status or enum field, `start` / `end` date or date-time fields, `dependencies` a multi link to the task type itself, and the template types carry the fields listed below.
- The starter setup (ADR-0044) fills it for the starter schema. An existing server sets it with `coreline settings set`.
- A reader gets it filtered on the server (rule 3): null when they may not see the task type, and null for each key whose field they may not see or which no longer fits the schema (a field retyped after the model was saved); hidden template types read as null.

### Step columns: a column spec `stepTasks` (ADR-0020)

`{ "key"?, "stepTasks": { "type": "task", "via": "entity", "step": "step", "fields": ["status", "assignees", "due"], "steps"?: [ids], "filter"?: {...}, "limit"?: 3 } }`

- For each row: `{ "<step id>": [{ id, version, fields }], "": [...] }`, the linked records of `type` whose `via` points at the row, grouped by their `step` link (`""` for none), first created first, at most `limit` per step (default 3, at most 20). `fields` holds only the requested fields the reader may see (hidden and unknown ones are left out alike, so the answer does not tell them apart; the step link must have one target type); `id` and `version` let a cell edit the task with the usual conflict check.
- `steps` keeps only those steps; `filter` is any filter on the tasks.
- One query per page, through the reader's permissions on the linked type, like other summary columns. It depends on the linked type, so realtime `columns_stale` already covers it.
- The client fills `type`, `via` and `step` from `tasks.model`; the server takes them as given, so step columns work for any linked type, not only tasks.

### Status rollups: a field setting `rollup`

A status or enum field may carry `settings.rollup`:

```json
{ "type": "task", "via": "entity", "field": "status",
  "rules": [ { "all": ["fin", "omt"], "then": "fin" }, { "any": ["ip", "rev"], "then": "ip" }, { "any": ["rdy"], "then": "rdy" } ],
  "else": "wtg", "auto": false }
```

- The first rule that holds gives the suggestion: `all` holds when every linked record's value is in the list (and there is at least one), `any` when at least one is; `else` applies otherwise; with no linked records, no suggestion.
- **Suggestion:** a column spec `{ "rollup": "<field>" }` gives per row `{ value, breakdown: [{ value, count }], total }`, computed over the linked records the reader may see.
- **Automation (`auto: true`):** after a change to a linked record (its value, its link, a create, delete or restore), the server recomputes the rollup of the parents involved and writes the field where it differs, as an ordinary journaled update by the server (actor null), one transaction per batch of parents. The rollup sees every linked record, not one reader's subset, since the written value is shared. It follows the journal from a cursor row (`rollup_cursor`) locked with `FOR UPDATE SKIP LOCKED` while a batch runs, like the notifier's, so several server processes never write twice. A version conflict (the parent edited meanwhile) reads the parent again and recomputes; a refused value (the field switched off in the parent's project) is logged and skipped, so one record never stops the follower. A rule a later schema change broke is skipped with a warning, and its column gives empty cells. A parent edited by hand keeps its value until the next linked change. Turning `auto` on writes nothing by itself: records roll up on their linked records' next change (the follower starts at the journal position of the migration that adds its cursor, and moves on whether or not a rule is automatic).

### Task templates: two entity types and one batch

Template records live in two types named by `tasks.model.templates` (the starter schema adds `task_template` and `task_template_item`, studio-wide):

- **Template:** `name` (text), `entity_type` (text, the type key it applies to), `condition` (long text: a filter on that type, JSON, optional), `auto` (checkbox: apply on create), `projects` (multi link to projects; empty means every project).
- **Item:** `template` (link to the template), `name` (text), `step` (link, the same target as the task's step field), `upstream` (multi link to items of the same template), `order` (number). Every other item field whose key and type also exist on the task type is copied to the task as a default (the starter adds `bid` and `priority`); the schema decides, no code lists them.

**Applying** (`POST /api/task-templates/apply { type, ids, template? }`, CLI `coreline tasks apply-template TYPE --ids ... [--template ID]`):

- Without `template`, each record gets the templates whose `entity_type` is its type, whose `projects` hold its project (or are empty), and whose `condition` matches it.
- For each record and item, a task is created unless the record already has a task with the same name and step (the link, step and name fields of `tasks.model`). So applying again adds only what is missing, and nothing existing is changed.
- A created task gets the record's project, the link to the record, the item's step, name and copied fields; `dependencies` gets the tasks (new or existing) of the item's `upstream` items on the same record.
- Everything is one `applyBatch` with the caller's permissions: one transaction, journaled, undone with `POST /api/undo { tx }` (ADR-0017). At most 500 records and 5,000 tasks per call. The answer is `{ tx, created, skipped: [{ id, reason }] }`.

Templates are read as configuration (like the task model), whatever the caller may see of the template types; the tasks are written with the caller's rights.

**On create:** `POST /api/batch` applies the `auto` templates of each created record in the same transaction, after the record's own operations (a batch extension in `applyBatch`), so the record and its tasks commit and undo together, and conditions see the stored record with its defaults. The tasks run under a savepoint: when they are refused (the caller may not create tasks or set one of their fields, a validation error, more than 5,000 tasks), only they are rolled back, the record is created, and the answer says so (`templates: { skipped }`, without naming fields for non-administrators); a template never widens what a user may do.

### Dependencies

`tasks.model.dependencies` names the dependency field, a multi link from the task type to itself. Writes to it refuse a cycle (a task that would end up upstream of itself through live tasks), checked in the write transaction after the batch's changes, restores and undo included; a transaction advisory lock per task type makes dependency writers take turns, so two concurrent writes cannot each close half a cycle. The Gantt (B4) draws arrows from it.

### CLI (ADR-0012)

- `coreline settings set tasks.model=JSON`;
- step columns and rollups through `coreline query TYPE --columns JSON`;
- `coreline tasks apply-template TYPE --ids 1,2 [--template ID]`, `coreline tasks templates [TYPE]`.

## Consequences

- Step columns cost one query per page for any number of steps and fields, instead of one pivot per step and field.
- Rollup suggestions are read-time and permission-aware; only the opt-in automation writes, visibly, in the journal, as the server.
- Templates are ordinary records: editable in grids, journaled, filterable, copyable between servers with schema export.
- A schema without steps, or with another task type, works by changing `tasks.model`; the features switch off where a key is null.
- Not done: propagating template changes to tasks already created (ShotGrid does not either); rollups through more than one link; the Gantt panel itself (stage 10).
