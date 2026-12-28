# ADR-0108: Pipeline editor help: tokens from the schema, schema checks while typing, publish-use warnings

- Status: accepted
- Date: 2026-12-28
- Extends: ADR-0016 (path templates and publishing), ADR-0051 (the project configuration screen)

## Context

The project configuration screen (`/admin/config`, ADR-0051) already edits roots, keys, templates, publish settings, software and pinning per scope, with the shared validator and a live preview on samples or a chosen record. Three things a ShotGrid Toolkit admin expects from a template editor were still missing:

- **Writing a template means knowing the keys by heart.** The admin types `{shot.code}` without seeing which types and fields exist, or which of them can be in a path.
- **Field mistakes show only on save.** The browser runs the shared validator without the schema, so `{shot.cod}` or a link field passes in the dialog and is refused by the server (ADR-0051: "the server still checks against the schema").
- **No warning before a change that breaks the link to existing files.** ADR-0016's consequences: paths are computed every time, so changing a template, root or key that publishes were made with means their recorded paths no longer read back with the configuration (`match`, `paths/parse`, the next version of a publish).

Constraints: rule 1 (types and fields come from the schema, nothing named in code), rule 3 (permissions on the server; this screen is administrators only), keep the server surface small.

## Options considered

For field checks:

1. **Ask the server to validate a draft** (a new dry-run endpoint). Exact, but one request per keystroke and a new capability with its CLI command.
2. **Run the shared validator with the schema in the browser.** `configProblems(config, schema)` already takes the schema; the web holds the schema the server sends (`GET /api/schema`). Chosen: same code as the server (rule 4's spirit), no new route.

For publish use:

1. **A new endpoint counting publishes per template.** Simple to call, but it duplicates what group counts already do.
2. **`POST /api/group-counts` on the publish type, grouped by its `template` field.** The publish type must have a text field `template` (ADR-0016), and text fields can be grouped. One request per scope, permission-checked like any read (an administrator sees every record). Chosen.
3. **Detect folders on disk.** The server usually cannot see studio storage (ADR-0016), so folders made by `coreline folders` or the agent cannot be found from here. Not done; the warning names publishes only and says folders on disk are not checked.

## Decision

### Tokens from the schema

The template dialog has an "Insert" row under the path:

- **Keys**: the configuration's free keys (`{version}`, `{ext}`, ...), with their type.
- **Fields**: an entity type picker, then its fields that can be in a path. Types and fields come from the schema; the field types are the shared validator's own list (`PATH_FIELD_TYPES`, now exported from `packages/shared/src/paths/config.ts`), plus `{type.id}`. In a project scope the project's schema is used, so types switched off for it are left out.
- **Templates**: `@other/` references to templates of the same root, except the edited one and those that already build on it (which would loop). A reference always goes at the start of the path, replacing an earlier one.

A token is inserted at the cursor (replacing a selection), and the preview and checks run again.

### Schema checks while typing

Every dialog of the screen runs `configProblems(config, schema)` with the schema in the shared format (`pathSchema` in `apps/web/src/lib/project-config.js`), so unknown types, unknown fields, fields of a type that cannot be in a path and a publish type without its required fields show inline before save. As before, only the problems the edit brings are listed. The server still validates on save.

### Publish-use warnings

When a scope is shown, the screen asks `POST /api/group-counts { type: publish.entityType, field: "template", filter }` once (for a project: its publishes; for the studio: every project's) and keeps the counts per template. A dialog then warns, without blocking the save, when the edit changes paths that publishes were made with:

- a template's path or root changed, or the template removed: that template and every template that builds on it with `@`;
- a root's path for any system changed, or the root removed: the templates of that root;
- a key changed or removed: the templates whose path uses it.

The warning says how many publishes use the affected templates and that their recorded paths will no longer read back with the new configuration; folders on disk are not checked. In the studio scope the count covers every project, including pinned projects and projects with their own entry, which the studio change does not reach; the text says so. A publish type that is missing, or counts that cannot be read, show no warning and no error: the warning is help, not a gate.

## Consequences

- No new server route, so no new CLI command (ADR-0012). `coreline query PUBLISH_TYPE --filter ...` already counts publishes per template for scripts.
- Deleted publishes are not counted (group counts skip the Trash). They still reserve their version numbers (ADR-0016), but no one opens them.
- Still open: warning on a record page when a field used in templates changes on a record that has publishes (ADR-0016 consequences), and a "move" tool that renames folders with the record.
