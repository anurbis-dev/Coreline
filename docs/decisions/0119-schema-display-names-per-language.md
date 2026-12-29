# ADR-0119: Schema display names per language

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0115 translated the interface and gave every account a language (`users.language`, null = the browser's), but
left schema display names as data in one language: entity types (singular and plural), fields, enum and multi-enum
choices, status lists and statuses read exactly as the admin typed them. A Russian-speaking artist therefore sees a
Russian interface with "Shots", "Pipeline step" and "Pending review" in it. ADR-0115 proposed optional per-language
names next to each display name as a follow-up.

Constraints: schema is data (rule 1) and stable keys never change; every metadata change is journaled in the same
transaction (rule 2); a field the reader cannot see never appears anywhere (rule 3); clients cache the schema in
memory and in IndexedDB (ADR-0057, ADR-0060); the server also writes names into its own outputs: CSV export headers
and file names (ADR-0084), global search groups, client-site configuration (ADR-0098/0099), validation messages. The
CLI, the Python client, the agent and the DCC panels all read `GET /api/schema`.

Page and tab names of dashboards and project navigation are user content edited in place (ADR-0103 and earlier), not
schema metadata; they are out of scope (see Consequences).

## Options considered

1. **Storage.**
   - One `display_i18n jsonb` per row holding every translated attribute: one column, but entity types have two names
     (singular, plural) and choices live inside `fields.settings`, so readers would still special-case shapes.
   - A separate `schema_names (kind, key, language, text)` table: normalized, but every load joins it, an edit touches two
     tables, and choices (inside field settings) would need synthetic keys.
   - **A `names jsonb` map `{ "ru": "Шот" }` next to every display name**: `entity_types.names` and
     `entity_types.plural_names`, `fields.names`, `status_lists.names`, `statuses.names`, and `names` on each choice
     object inside `fields.settings.values`. Same shape everywhere, read with the row that holds the main name.
2. **Where the language is resolved.**
   - On the client, from the full map: one schema response for every language. But the server writes names itself
     (CSV headers, search groups, client-site labels, messages), so it needs a resolver anyway, and every other client
     (CLI, Python, agent, DCC panels) would need its own copy of the fallback rule; the IndexedDB cache and the agent's
     cache would have to carry every language's names forever.
   - **On the server, per reader**: every response is already per reader (permissions); one resolver serves REST,
     CSV, search, client site and messages; clients keep reading `label` unchanged.
3. **Which language a request reads.** The account's stored language, then the request's `Accept-Language`, then
   English; or the reverse order. The account's choice is what the person picked explicitly, and the web client sends
   the page's language as `Accept-Language`, which equals the account language whenever one is set (ADR-0115 reloads the
   page otherwise), so **account first, then `Accept-Language`, then English**.

## Decision

- **Storage (migration 0059, additive).** `names jsonb NOT NULL DEFAULT '{}'` on `entity_types`, `fields`,
  `status_lists` and `statuses`, plus `entity_types.plural_names`; each must be a JSON object. Choices keep their
  translations in `settings.values[i].names`. A map's keys are languages from `UI_LANGUAGES` (shared package), values
  are non-empty trimmed strings of at most 200 characters (the label limit). The main `label` stays required: it is the
  **primary display name**, in whatever language the admin types, and the fallback for every language without a
  translation. English may be a translation too (a studio that types Russian main names can add English ones).
  Stable keys never change; translations are labels only.
- **Resolution.** `nameIn(label, names, language)` in `packages/shared/src/names.ts`: the translation for the language,
  else the primary name. The server keeps one localized copy of the loaded schema per language
  (`localizeSchema(loaded, language)`, memoized per loaded schema; the same object when the schema has no translation
  for that language). Every reader path compiles access from that copy (`accessFor`'s cache key includes the
  language), so `access.schema` — what REST, CSV export, search, the client site and realtime subscriptions
  read — carries names in the reader's language with no per-module code. Writes, the admin
  editor's responses, schema export, the journal and automation descriptions use the primary names.
- **Reader language.** `users.language`, else the best `Accept-Language` match among `UI_LANGUAGES` (`en-GB` → `en`;
  `*` and unknown tags count as none), else English. `GET /api/schema?language=xx` asks for one language explicitly and
  `language=primary` asks for the stored names (the admin editor, `coreline schema show --language primary`).
  `GET /api/schema` reports the language it resolved (`language`, null for primary) and every item's translations
  (`names`, and `pluralNames` on types, only when present), so an editor can show them; an item whose `label` is a
  translation also carries `primaryLabel`, so a name typed in any language still matches (CSV import).
- **Notifications** store record references and changed field keys, not names; the web client draws them with the
  reader's schema, so they follow the reader's language with no server change.
- **Caches.** The web client sends the page language as `Accept-Language` on every API call and keys the stored
  schema document by it (`schema:<language>:<project>`); the admin editor's primary schema is a separate document.
  A language switch reloads the page (ADR-0115), so a page never mixes languages. Realtime carries keys and values
  only (rule 5); a translation edit is a schema change that moves the metadata version, so every client drops its
  schema and reads it again in its own language.
- **Editing.** The create and patch routes for types, fields and status lists take `names` (and `pluralNames` for
  types); choices and statuses take `names` per item inside their full lists. A patch **merges** maps: a string sets a
  language, `null` or `""` removes it, other languages stay. In a full list of choices or statuses, an item sent
  without `names` keeps the translations it had (scripts and older clients lose none) and `names: {}` clears them;
  the web editor always sends the map. Schema import checks every translation in its plan, before anything changes. The change is in the same transaction as any schema edit,
  bumps the metadata version and writes the usual `schema` event with the names before and after. Only
  administrators edit the schema, as before.
- **Search and filters.** Filters and saved views store keys, so they are unaffected. Global search matches record
  values, not schema names. Where a person types a schema name — CSV import column headers and choice values — every
  name of the item matches (primary and each translation), whatever the reader's language.
- **Templates.** Schema export carries `names` / `pluralNames` on every item. Import stays additive: a new item is
  created with its translations; an existing item gains translations for languages it lacks and never loses or
  changes one it has (each such addition is listed in the plan as `names` and is a journaled schema change). Choice
  translations are ignored when comparing settings for conflicts. The starter template gains Russian names for its
  types, fields, choices and statuses in studio terms (шот, ассет, задача, версия, плейлист, заметка); re-importing it
  on an existing server only adds missing Russian names.
- **CLI.** `--name LANG=TEXT` (repeatable; empty text removes) on `schema add-type|update-type|add-field|update-field|
  add-status-list|update-status-list`, `--plural-name LANG=TEXT` on types, `schema names TARGET [LANG=TEXT...]` for
  any item including choices and statuses (shows translations without pairs), `schema show --language LANG|primary`.

## Consequences

- An admin can make the whole studio read in Russian (or English) without touching keys, filters, permissions or
  automation rules. Adding a language later needs no migration: the maps take any code added to `UI_LANGUAGES`.
- The server keeps at most one extra copy of the loaded schema per language with translations; the copy shares fields'
  definitions, storage and functions and replaces only label-bearing objects. Measured cost is in the order of the
  existing per-reader access compilation, which is cached by language as well.
- Responses differ by language: anything caching schema responses must key them by the reported `language`. The agent's
  local schema cache follows the account that signed in to it; it is refreshed on the next metadata change.
- Server messages that quote a schema name (for example "already used by another Шот") use the reader's name inside an
  English sentence, as they did with primary names in another language.
- Not translated yet: dashboard/page/tab names and saved view names (user content), notification rule labels,
  automation rule descriptions, path template names, and Coreline Deck panels (they read schema names from the agent,
  which resolves them for its account).
