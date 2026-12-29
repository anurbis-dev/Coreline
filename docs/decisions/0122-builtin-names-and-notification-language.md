# ADR-0122: Names of built-in schema items per language, and notifications in the reader's language

- Status: accepted
- Date: 2026-12-29

## Context

ADR-0119 gave every stored display name optional translations (`names`) and resolves them per reader
(`localizeSchema`). Two gaps remained:

1. **Built-in items have no translations.** The server creates some schema items itself, in English: the project
   type ("Project", "Projects") and its `name` field (`ensureBuiltins`), the `thumbnail` field every new type gets
   ("Thumbnail"), and the client-site flag that migration 0045 added ("Show on client site"). Servers that imported
   the starter template after ADR-0119 have Russian names for most of them, but not for `project.name` (not in the
   template, since it always exists) and not for items created before. And the system columns every type has (`id`,
   `created_at`, `updated_at`, and `project` on project-scoped types) are not stored at all: `MetaService.load`
   makes them up with the key as the label, so a grid header reads `created_at` in every language and an
   administrator cannot rename it.
2. **Notifications.** The question was whether notification text follows the recipient's language. Notifications
   are stored as structured data (ADR-0023): a row per recipient with the event's sequence, reasons and record; the
   event holds field keys and values. Nothing renders text on the server: there is no e-mail, push or digest
   channel today. The web Inbox draws each line at read time from the reader's schema (already localized by
   ADR-0119) and the web i18n catalogs. Other API readers (CLI, scripts, the Python client) get keys only and must
   fetch the schema to name anything.

Constraints: schema is data and editable by administrators (rule 1); every change journaled in its transaction
(rule 2); an administrator's own names are never overwritten; no field the reader cannot see appears anywhere (rule 3).

## Options considered

1. **Default names of server-made stored items (project type, `project.name`, `thumbnail`, client flag).**
   - Keep English and let administrators translate them: every studio repeats the same work.
   - **Create them with translations from one catalog in the shared package, and give existing servers the missing
     translations once, in a migration, only where the item still has its built-in English label and no translation
     for that language.** An item an administrator renamed, translated or cleared afterwards is not touched again.
   - Add missing translations at every server start: an administrator could never remove one (it would come back).
2. **System columns (`id`, `created_at`, `updated_at`, `project`).**
   - Translate them only in the web client (`admin.systemField.*` already exists for the access screen): the CSV
     export, the CLI and every other reader still see keys, and an administrator cannot rename them.
   - Store them as rows in `fields`: every reader of `fields` (storage, settings, retire, reorder, import, export)
     would have to learn they are not ordinary fields.
   - **Defaults from the same shared catalog, applied when the schema is loaded, plus an optional per-type override
     row in a small table `builtin_field_names` holding the administrator's label and translations.** `project`
     follows the project type's own names (a studio that calls projects "Shows" gets a "Show" column) until it is
     overridden.
3. **Notification text: send time or read time.**
   - Render at send time and store the text: the language is fixed when the event happens, a rename never reaches old
     notifications, and the text could leak a field the reader loses access to later.
   - **Read time, as today**: the stored notification stays structured; each read resolves names through the
     reader's localized, permission-filtered schema, and the wording comes from the client's i18n catalogs.

## Decision

- **Catalog.** `BUILTIN_NAMES` in `packages/shared/src/names.ts` holds the English primary label and the
  translations of every item the server makes: `project` type (singular and plural), `project.name`, `thumbnail`,
  the client-site flag, and the system columns `id`, `created_at`, `updated_at`. Russian: «Проект» / «Проекты»,
  «Название», «Превью», «Показывать на сайте клиента», «ID», «Создано», «Обновлено» (the same words as the starter
  template and the web catalogs).
- **New servers and new types.** `ensureBuiltins` creates the project type and `project.name` with the catalog's
  translations; `createEntityType` creates the `thumbnail` field with them.
- **Existing servers (migration 0061).** Adds each missing translation to the project type, `project.name`, every
  `thumbnail` image field and every client-site flag checkbox, only where the label is still the built-in English one
  and that language has no translation. One `_schema` event (source `migration`) lists every change with its before
  and after, and the metadata version and every touched type's version move, so clients reload the schema.
  Idempotent; a renamed or translated item is left alone, and an item whose translation an administrator later
  removes keeps it removed.
- **System columns.** `MetaService.load` labels them from the catalog (`project`: the project type's label and
  translations). An administrator may change a system column's label and translations per type with the ordinary
  field route (`PATCH /api/schema/entity-types/:type/fields/:key`, only `label` and `names`; anything else is refused
  as before) or the CLI (`coreline schema update-field TYPE created_at --label ... --name ru=...`, `coreline schema
  names TYPE.created_at ru=...`). The first edit stores the whole current name (label and translations) in
  `builtin_field_names (entity_type, key, label, names)`; from then on the row is the name, and later catalog
  changes do not touch it. A save that changes nothing stores nothing (the name keeps following the catalog and, for
  `project`, the project type); two first edits at once are serialized with an advisory lock. The change is journaled
  as a `schema` event like any field edit. The admin panel shows an "Edit" button on system fields with the label and
  translations only, and the web client's fixed names for system columns (the access report, linked-record tables)
  are gone: every screen reads the schema's name.
- **Notifications are rendered at read time**, in the reader's language. `GET /api/notifications` now also carries
  the names each line needs, resolved through the reader's access schema (`typeLabel`, and `fields`: the changed
  fields that remain visible, each with `key` and `label`), so the CLI, scripts and the Python client can show a line
  without a schema fetch and in the account's language. The web Inbox keeps its wording in the i18n catalogs
  (`inbox.created`, `inbox.changed`, `inbox.updated`) and takes names from these fields, falling back to its schema.
  Client-site notices (ADR-0100) already read the reader's localized schema and are unchanged. When a send-time
  channel arrives (e-mail or a digest), it renders per recipient with that recipient's language and access at send
  time, from a server catalog; this ADR's read-time rule stays for the Inbox.

## Consequences

- A Russian-speaking studio reads «Создано», «Обновлено», «Проект», «Название», «Превью» everywhere (grids, CSV
  headers, record pages, the CLI) with no setup, and can still rename any of them.
- English labels of system columns change from keys (`created_at`) to words (`Created`): CSV export headers read
  "Created" and "Updated". Filters, saved views, sorting and the API use keys, so nothing that stores a reference
  changes. CSV import never maps a column to a system column, as before.
- `localizeSchema` now always has Russian names to apply, so a Russian reader always gets a localized copy (one per
  schema version; the cost ADR-0119 measured).
- Schema export does not carry system-column overrides yet; a template can rename them only through the admin panel
  or the CLI after import. Notification rule labels stay in one language (ADR-0119 follow-up).
