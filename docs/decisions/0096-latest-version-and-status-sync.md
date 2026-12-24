# ADR-0096: Latest version and review status sync in the starter schema

- Status: accepted
- Date: 2026-12-24

## Context

Gap #21 of `docs/plans/shotgrid-parity.md`: a ShotGrid studio expects

- a shot, an asset and a task to show their **latest version** (its name and review status) in a grid column, filterable and sortable;
- **review status sync**: when an artist submits a version, its task goes to Pending review; a retake or an approval of the version moves the task the same way; a shot or asset goes In progress when its work starts and Final when all its tasks are done.

ShotGrid does the first with preset query fields on the starter schema and the second with code in its event daemon. Coreline already has both mechanisms as data:

- **Query fields (ADR-0070)**: `latest` of a child field through a link, computed on read with the reader's permissions, filterable and sortable, refreshed by `columns_stale`.
- **Automation rules (ADR-0087)**: metadata rules run inside the write transaction, journaled with `source = automation` and the rule's id, undone with the user's change, administered in Admin → Automation and with `coreline automation`.

What is missing is only the preset: a fresh server starts with neither, and an existing server has no way to take a set of rules from a file in one step (`automation create` takes one rule).

Rule 1 forbids naming `version`, `shot` or `task` in generic code: the preset must be data in `templates/`.

## Options considered

1. **Code in the write path** ("when a version's status changes, set its task's"): what ShotGrid's daemon does. Breaks rule 1, cannot be turned off or changed per studio, duplicates the automation engine.
2. **A new setting `review.model`** (version type, its task link, a status map) read by a dedicated follower. A second engine for one rule shape; rules already express it with undo, run logs and the admin editor.
3. **Starter data on existing mechanisms**: query fields in `templates/production-schema.json`, and rules in a new `templates/automation-rules.json` applied by the starter setup (ADR-0044) and importable on existing servers by one CLI command.

## Decision

Option 3. No migration and no change to the engines: the work is template data, a rules import (service, route, CLI) and the starter setup calling it.

### Latest version: query fields in the starter schema

Appended at the end of their types (additions only, ADR-0036's rule for template edits):

| Type | Key | Label | Definition |
|---|---|---|---|
| shot, asset | `latest_version_code` | Latest version | `{ "type": "version", "via": "entity", "op": "latest", "field": "code" }` |
| shot, asset | `latest_version_status` | Latest version status | `{ "type": "version", "via": "entity", "op": "latest", "field": "status" }` |
| task | `latest_version_code` | Latest version | `{ "type": "version", "via": "task", "op": "latest", "field": "code" }` |
| task | `latest_version_status` | Latest version status | `{ "type": "version", "via": "task", "op": "latest", "field": "status" }` |

- "Latest" is newest by creation, the query field default, as in ShotGrid. `version_number` is not used: it is empty on versions not made by the publish flow.
- The status field takes the `version_status` list (ADR-0070 derives the settings), so its pills, filters and sorts match the version page.
- The keys end in `_code` on purpose: a later `latest_version` **link** to the version record itself (with its thumbnail and click-through) needs `latest` to return the child record, a small ADR-0070 extension that is not part of this decision. That key stays free for it.
- Permissions are those of every query field: a reader sees the latest version they may see, null when they may not see versions or the summarized field.

### Status sync: starter automation rules

`templates/automation-rules.json`, format `coreline-automation`, holds rule inputs as `POST /api/automation/rules` takes them (key, name, description, type, enabled, definition). The starter set:

| Key | Subject | Trigger | Condition | Action |
|---|---|---|---|---|
| `version_submitted_task_review` | version | create; update of `status` | status in Pending review, In review (`pend`, `rev`), and the task is not Final, Omitted or On hold | its `task`: status Pending review (`rev`) |
| `version_retake_task_retake` | version | create; update of `status` | status is Retake (`rtk`), the task not closed as above | its `task`: status Retake (`rtk`) |
| `version_approved_task_approved` | version | create; update of `status` | status is Approved (`apr`), the task not closed as above | its `task`: status Approved (`apr`) |
| `shot_in_progress_from_tasks` | shot | its tasks' `status` (`task.entity`) | shot is Waiting and any task is In progress, Pending review, Retake, Approved or Final; or shot is Final and any task is In progress, Pending review or Retake (work reopened) | status In progress |
| `shot_final_from_tasks` | shot | its tasks' `status` | shot is Waiting, In progress or Pending review; all its tasks are Final or Omitted; at least one is Final | status Final |
| `asset_in_progress_from_tasks`, `asset_final_from_tasks` | asset | as for shots | as for shots | as for shots |

- Chains run in one transaction: approving the last version of a shot's last task can move the task, then the shot; one Undo takes all of it back (ADR-0087).
- "All tasks" needs at least one task (ADR-0087), so an empty shot is not Final; a shot whose tasks were all omitted is not Final either (one must be Final). "Approved" tasks do not finish a shot: Final stays a deliberate step, as in the ShotGrid default workflow.
- **Closed records stay closed.** An On hold or Omitted shot or asset is never moved by its tasks; a version on a Final, Omitted or On hold task (a stray publish, an old version re-statused) leaves the task as it is. A Final shot goes back to In progress when one of its tasks is reopened (a retake), so the shot never reads Final over open work.
- The rules are **enabled** on a fresh server: the preset is the point, every write they make is in the journal "by automation", and an administrator turns any of them off in one click. Writes by hand win until the next triggering change, as with every rule.

### Importing rules: one service, route and CLI command

`importRules(pool, schema, actorId, rules, { dryRun, enabled })` (`apps/server/src/automation/service.ts`):

- In one transaction holding `meta_version` (as every rule change), for each input in order: **skipped** when its key is taken (a live rule, or a deleted one, whose key stays reserved, ADR-0087) or when it does not fit the schema (a trimmed template without versions, a renamed status); otherwise **created**, journaled as `_automation` like any rule creation. The answer lists `created` and `skipped: [{ key, reason }]`.
- Skipping rather than failing makes the import idempotent: running it again after an upgrade adds only new rules and never touches ones an administrator changed.
- `enabled: false` imports every rule switched off, to review them first.
- `POST /api/automation/import { rules, dryRun?, enabled? }`, administrators only (403 otherwise, like every automation route); at most 200 rules per call.
- CLI (ADR-0012): `coreline automation import FILE [--dry-run] [--disabled]`; `FILE` is a `coreline-automation` document or a bare array of rule inputs.

The starter setup (`ensureStarterSetup`) calls the same service with no actor (the server itself, as for its other starter writes), after the schema and settings.

### Existing servers

Nothing changes on its own. To take the preset, an administrator runs, after a backup (`deploy/backup.sh`, see `deploy/README.md`):

```
coreline schema import templates/production-schema.json --dry-run
coreline schema import templates/production-schema.json
coreline automation import templates/automation-rules.json --dry-run
coreline automation import templates/automation-rules.json [--disabled]
```

The schema import only adds the query fields (computed, nothing stored, no table rewrite). A server whose schema differs gets the rules that fit, with a reason for each skipped one.

## Consequences

- A fresh server shows the latest version on shots, assets and tasks, and syncs review status, with no code naming those types.
- The behaviour is visible and editable where studios expect it: the fields in Admin → Schema, the rules in Admin → Automation, each run in the rule's log.
- Query fields cost one indexed lookup per row and field (ADR-0070, +3 ms for three on a page of 100); the two per type added here are within that.
- The rules add a lock and a condition read on version and task writes (ADR-0087: +3.5 ms p50 at 10 triggered rules); a version write triggers 3, a task write 2.
- Not done: the `latest_version` link (needs `latest` to return the child record), and "the task's latest version only" conditions (a status change on an older version also moves the task, as in ShotGrid).
