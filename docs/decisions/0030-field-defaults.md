# ADR-0030: Default values for fields

- Status: accepted
- Date: 2026-11-17

## Context

A new record gets only what the client sends. ShotGrid lets an administrator set a default per field: a status list starts at "wtg", a checkbox is off or on, a number is 0, a task links to a given pipeline step, a date is "today". Without this, every client (web forms, the CLI, scripts, the Blender add-on, publishing) must know and repeat each studio's conventions, and an artist who may not edit `status` cannot create a task with a sensible status at all.

What exists today:

- `normalizeFieldValue` (`packages/shared/src/values.ts`) turns a missing checkbox into `false`. That is the only implicit default; status fields have no "first status" logic, a task created without `status` has none.
- Field settings are free JSON (`fields.settings`), validated per type in `MetaService` (ADR-0019) and passed through by `GET /api/schema`, also to non-admins.
- Every write goes through `applyBatch` (ADR-0007). With a user's access it checks the type operation, edit permission on each field the request names, and the row condition on the stored result (ADR-0009).
- Relative dates in filters count days in the reader's time zone, sent with the request (`timeZone`, ADR-0006 amendment); the server stores no time zone per user.

## Options considered

1. **Clients fill defaults in.** No server change, but every client repeats the logic, scripts and the agent forget it, and a user without edit permission on a field still cannot get its default.
2. **A database column default.** Only works for filterable fields with a real column, not for JSON storage, dynamic values ("today", "me"), or links, and the journal event would not carry the value.
3. **A default in the field's settings, applied by the write path on create.** One place, every client and path gets it, the journal sees it, permissions see it.

## Decision

Option 3.

### Where it lives

`settings.default` on the field. Absent means no default. It is set with the other settings (`POST /api/schema/entity-types/:type/fields`, `PATCH .../fields/:field` with `settings: { default }`; `null` removes it) and checked when it is set:

- **Literal values** for `text`, `longtext`, `url`, `email`, `color`, `number`, `percent`, `duration`, `currency`, `timecode`, `checkbox`, `date`, `datetime`, `enum`, `multi_enum`, `status`, `tags`, `entity`, `multi_entity`. They go through `normalizeFieldValue` against the field and are stored normalized (a color in lower case, a number rounded to its decimals). An empty value ("" or []) means no default.
- Choice and status keys must exist and be visible: a hidden choice is refused. Hiding a choice or status that is some field's default is refused too ("change the default first"), so a default is always a choice people can pick.
- Links must point at live targets and at records that exist and are not deleted.
- **Dynamic values:** `{ "today": true }` for `date`, `{ "now": true }` for `datetime`, `{ "me": true }` for `entity` and `multi_entity` (ADR-0009 "Me": the user's linked production record; a multi link gets a list of one).
- No defaults for `file` and `image`, and none on a `unique` field (the second record would clash); making a field with a default unique is refused as well.
- A checkbox already reads a missing value as `false`, so only `true` changes anything; the admin panel still shows "none / on / off".

The shared module `packages/shared/src/defaults.ts` holds the checks and the resolution, so the server, and later the agent or an offline client, give the same answer.

### When it applies

On **create only**, inside `applyBatch`, for fields the operation does not name. An explicit `null` means "empty" and is kept. Defaults are filled in before the required check, the unique check, the link existence check, the row condition check on the new record, and the journal event, so:

- a required field with a default can be omitted;
- the row condition sees the defaulted values (a rule "may create tasks whose status is wtg" accepts a task created without a status when the default is wtg);
- the event's `changes` carry the defaulted values like any other.

**Defaults ignore field permissions.** Per-field edit permission is checked only for the fields the request names. An artist who may not edit `status` still creates a task, and its status gets the default; that is the point. A field the user cannot see still gets its default; the user's answer and events do not show it, as with any hidden field.

Dynamic values at create time:

- `today` is the calendar date in the time zone sent with the batch (`timeZone`, IANA, as on queries; the web client sends the browser's), otherwise UTC. The server keeps no per-user time zone.
- `now` is the time of the batch.
- `me` is the creating user's linked record. With none, a type that is not a target of the field, or a deleted record, the field gets no value (and a required field fails with "a value is required").

A stored default that no longer applies (its linked record was deleted, its target type retired) gives no value instead of failing every create.

### Other paths

- Everything that creates goes through `applyBatch`, so `/api/batch`, publishing, and the CLI get defaults. Bulk edits only update, and undo turns creates into deletes and back into restores, which keep the record's own values: no defaults there.
- Restoring a retired field re-checks its default in the same transaction and is refused while the default names a hidden status or choice or a retired target type; unhide or restore that first, then restore the field (a live field whose target type is retired just gets no value on create).
- Schema export and import carry `settings.default` like other settings. Literal links name records by id, which differ between servers, so export leaves them out (`me` stays). Import validates a default like the API does. The import conflict check ignores `default`: a template with a new default does not block re-importing it into a server that has the field; the existing field keeps its default.
- The starter schema sets ShotGrid-like defaults: status `wtg` for tasks, shots, assets, and episodes, `pend` (pending review) for versions, `active` for projects, `normal` task priority. Notes get none: replies are notes too (`reply_to`) and have no status, so a default would count every reply as an open note; the notes screen sends `open` for a new topic itself.

## Consequences

- One place decides what a new record starts with; clients may show `settings.default` to prefill create forms, but they do not have to.
- Admins can make a field required without breaking clients that never send it, by giving it a default.
- Later, each needing its own discussion: defaults computed from other values or links (a task takes its shot's sequence, "today + 7 days"), defaults per project, "set when empty" on update, a user's own stored time zone, and defaults for file fields.
