# HTTP API (M1)

Every `/api` route except sign-in needs a signed-in user: the `coreline_session` cookie set by `POST /api/auth/login` (browsers; `cuetrack_session` from before the rename is still accepted and cleared on the next sign-in, ADR-0035), or `Authorization: Bearer <token>` with a session token or an API key (scripts, the desktop agent). Data routes run with the user's permissions (ADR-0009): hidden types and fields behave as if they did not exist, hidden records as if missing. Request and response bodies are JSON. Errors look like `{ "error": { "code", "message", ... } }` with codes `unauthorized` (401), `forbidden` (403), `password_change_required` (403, see below), `temporary_password_expired` (403, see below), `invalid` (400), `not_found` (404), `conflict` (409, with `current` record), `too_many_attempts` (429), `internal` (500).

Every other `GET` path outside `/api` and `/health` serves the web client (ADR-0025): a file from `apps/web/src`, or `index.html` for client pages such as `/login`.

`deploy/install.sh` creates the first administrator (`admin`) and prints the generated password once.

## Accounts

| Method and path | Body | Returns |
|---|---|---|
| `POST /api/auth/login` | `{ login, password, returnToken? }` | `{ user, expiresAt, passwordChangeRequired, token? }` and the session cookie; 429 after repeated failures |
| `GET /api/auth/local` | | `{ login }`: the login this request may sign in as without a password (ADR-0029), or null |
| `POST /api/auth/local` | `{ returnToken? }` | like `/auth/login`, without a password; 404 unless `LOCAL_SIGN_IN` is set and the request comes from the same machine |
| `POST /api/auth/logout` | | clears the session |
| `GET /api/auth/me` | | `{ user, via, passwordChangeRequired, cacheEpoch }`; `user.mustChangePassword` is the account's flag; `cacheEpoch` (server version, metadata version, permissions version) changes whenever data a client stored may no longer be valid (ADR-0057) |
| `GET /api/auth/account` | | `{ account }`: the caller's own account (see below), the current session marked `current` |
| `POST /api/auth/password` | `{ currentPassword?, newPassword, signOutOthers? }` | `{ ok, sessionsRevoked }`; `currentPassword` is required when the account has a password (400 `wrong_password`, 429 after 10 wrong ones in 15 minutes); clears "must change"; other sessions end unless `signOutOthers: false`; the calling session continues |
| `DELETE /api/auth/sessions` | | `{ revoked }`: ends every other session of the caller |
| `DELETE /api/auth/sessions/:id` | | ends one of the caller's sessions |
| `GET /api/auth/api-keys`, `POST /api/auth/api-keys`, `DELETE /api/auth/api-keys/:id` | `{ name, expiresAt? }` | the token is shown once at creation |

**Passwords** (ADR-0054): at least 10 characters, at most 1000, not the login. **Forced change:** while an account must change its password, its sessions get `403 { error: { code: "password_change_required" } }` on every route except `GET /auth/me`, `POST /auth/password`, `POST /auth/logout` and the sign-in routes, and no WebSocket. API keys keep working, and sessions started by local sign-in (ADR-0029) are not forced. **Temporary passwords** from a reset work for 72 hours (`password.expiresAt`): after that the right temporary password answers `403 { error: { code: "temporary_password_expired" } }` at `POST /auth/login` and as the current password of `POST /auth/password`; an administrator resets it again.

**Account management** (administrators, ADR-0054). `GET /api/admin/users` lists `{ users: [{ id, login, name, email, isAdmin, active, person, mustChangePassword, createdAt, lastSignInAt, password: { set, mustChange, changedAt, expiresAt }, sessions, apiKeys }] }` (`sessions` and `apiKeys` are counts of live ones; no hash is ever sent). `GET /api/admin/users/:id/account` answers `{ account: { user, createdAt, lastSignInAt, password: { set, mustChange, changedAt, expiresAt }, sessions: [{ id, createdAt, lastSeenAt, expiresAt, local, userAgent, current }], apiKeys: [{ id, name, createdAt, lastUsedAt, expiresAt, revoked }] } }`.

| Method and path | Body | Returns |
|---|---|---|
| `PUT /api/admin/users/:id/password` | `{ password, mustChange?, revokeSessions? }` | `{ ok, sessionsRevoked }` |
| `POST /api/admin/users/:id/password/reset` | `{ revokeSessions? }` | `{ temporaryPassword, sessionsRevoked }`, once, `Cache-Control: no-store`; the user must change it at the next sign-in; it expires after 72 hours |
| `POST /api/admin/users/:id/password/require-change` | `{ required? }` (default true) | `{ user }`; 400 for an account without a password |
| `DELETE /api/admin/users/:id/sessions` | | `{ revoked }` |
| `DELETE /api/admin/users/:id/sessions/:session` | | `{ ok }` |
| `DELETE /api/admin/users/:id/api-keys/:key` | | `{ ok }` |

`revokeSessions` defaults to true for another user's account and false for one's own; the administrator's current session always stays. These actions are limited to 60 per administrator in 15 minutes (429). Every account change writes a `_user` journal event (`{ field: [before, after] }`, plus `password: "set" | "reset" | "changed"`, `sessionsRevoked`, `apiKeyCreated`, `apiKeyRevoked`); no password or hash is ever journaled. Administrators' WebSockets receive `{ t: "users", ids }` after account changes. CLI: `coreline users account|sessions|revoke-sessions|revoke-key|set-password|reset-password|require-password-change`, `coreline me [account]|sessions|revoke-sessions|password`.

Administrators only: `GET/POST /api/admin/users` (`POST`: `{ login, name, email?, password?, mustChangePassword?, isAdmin?, person? }`), `PATCH /api/admin/users/:id` (`login`, `name`, `email`, `active`, `isAdmin`, `password`, `person`; the login local sign-in names cannot be renamed), `GET /api/admin/groups` (`{ groups: [{ key, name, members: [userId] }] }`), `POST /api/admin/groups`, `POST /api/admin/groups/:key/members` (`{ userId, remove? }`), `GET /api/admin/roles`, `PUT /api/admin/roles/:key` (`{ name, rules }`), `POST /api/admin/roles/:key/assignments` (`{ userId | group, projectId?, remove? }`). Schema changes, export, import, and field jobs are administrators only too. An administrator is a user holding the built-in role `admin` ("Administrator") studio-wide, directly or through a group (ADR-0044); `isAdmin` on a user is read from that and, in `POST`/`PATCH /api/admin/users`, adds or removes the user's own studio-wide assignment. `GET /api/admin/roles` marks the role `builtin: true` and lists it first; `PUT` on it is refused (403). Assigned in one project, the role gives full access to that project's records and no administration. A change that would leave no active administrator (removing an assignment or a group member, demoting, deactivating) is refused with 403.

A rule: `{ "entityType": "task", "ops": ["view", "edit"], "where": { "field": "assignees", "op": "contains", "value": { "me": true } }, "fields": { "view": ["name", "status"], "edit": ["status"] } }`. `entityType` may be `"*"`. A role assigned with `projectId` applies only inside that project. A rule may also carry `"review": [...]`, the review capabilities it grants on the file and image fields it covers (ADR-0039): `view` (with the `view` op), `write`, `noteState`, `reviewState` (with `edit`); left out, a rule grants every capability its ops imply.

`GET /api/admin/users/:id/access?project=ID` (administrators) answers "why can X see this?": the user's compiled access as `{ user: { id, login, name }, admin, project, types: [{ key, ops: { view, create, edit, delete }, fields: { view, edit } }] }`. Each op is `"all"`, `"filtered"` (a row condition applies) or `"none"`; `fields.view` and `fields.edit` are `"all"` or lists of field keys; only types the user may see are listed, and an administrator gets `"all"` everywhere. With `project`, rows are counted inside that project: a project role without a condition is `"all"` there, and roles for other projects do not count. The CLI has it as `coreline users access LOGIN|ID [--project ID]`.

## Data

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/schema` | | `{ version, entityTypes: [{ key, label, labelPlural, projectScoped, fields: [...] }] }` |
| `POST /api/schema/status-lists` | `{ key, label, statuses: [{ key, label, color? }] }` | schema |
| `POST /api/schema/entity-types` | `{ key, label, labelPlural?, projectScoped? }` | schema |
| `POST /api/schema/entity-types/:type/fields` | `{ key, label, type, required?, filterable?, settings?, description?, projectDefault? }` | schema |
| `POST /api/schema/entity-types/:type/fields/:field/filterable` | `{ filterable }` | 202, job `{ id, state, progress, error }`; data moves in the background (ADR-0008) |
| `GET /api/schema/jobs?entityType=TYPE` | | `{ jobs }`: the newest job of each field of the type, any state |
| `GET /api/schema/jobs/:id` | | job |
| `GET /api/schema/export` | | schema document (`format: "cuetrack-schema"`) as a file |
| `POST /api/schema/import` | `{ document, dryRun? }` | `{ plan: { statusLists, entityTypes, fields, conflicts }, applied }`; only adds, any conflict blocks it |
| `POST /api/batch` | `{ ops: [...], timeZone? }`, see below; `timeZone` (IANA) is where a `{ "today": true }` default counts the date (default UTC) | `{ seq: { first, last } \| null, records, templates? }`; `templates: { created, skipped: [{ index, reason }] }` when "apply on create" task templates ran (ADR-0058) |
| `POST /api/query` | `{ type, filter?, sort?, limit?, cursor?, includeDeleted?, timeZone?, columns? }` | `{ records, nextCursor }`; `timeZone` (IANA) is where relative dates in the filter count days; with `columns` (ADR-0020) each record has `columns: { key: value }` |
| `POST /api/columns` | `{ type, ids, columns, timeZone? }` | `{ values: { id: { key: value } } }` for up to 1,000 rows |
| `POST /api/count` | `{ type, filter? }` | `{ count }` |
| `POST /api/group-counts` | `{ type, field, bucket?, filter?, timeZone? }`, or the batch form `{ type, filter?, timeZone?, sections: [{ key?, field, bucket?, selection?, order?, limit? }] }` (ADR-0048) | `{ groups: [{ value, count }], truncated }` (at most 5,000 groups); batch: `{ sections: { key: { groups, total, truncated } } }` |
| `GET /api/records/:type/:id` | | record |
| `GET /api/records/:type/:id/history?limit=&beforeSeq=` | | `{ entries: [{ seq, at, op, actor, changes }] }`, newest first, only visible fields |

Batch operations (one transaction, up to 1000):

```json
{ "ops": [
  { "op": "create", "type": "shot", "ref": "s1", "fields": { "project": { "type": "project", "id": 1 }, "code": "sh010" } },
  { "op": "create", "type": "task", "fields": { "project": { "type": "project", "id": 1 }, "entity": { "type": "shot", "ref": "s1" } } },
  { "op": "update", "type": "task", "id": 42, "version": 3, "fields": { "status": "ip" } },
  { "op": "delete", "type": "task", "id": 43, "version": 1 },
  { "op": "restore", "type": "task", "id": 43, "version": 2 }
] }
```

Sorting through a link path (ADR-0048): a sort key's `field` may be a path through single links (`{ "field": "entity:shot.sequence.code" }`), in `/api/query`, realtime views and saved views (which also take a path as `groupBy`); a hidden or missing record on the way sorts as empty, and the cursor carries the path values. CLI: `coreline query TYPE --sort entity:shot.code,-name` (`--sort=-path` when the first key is descending).

Filters: see ADR-0006. Date and date-time comparisons (`gt`, `gte`, `lt`, `lte`, `between`) also take a calendar period `{ "unit": "day|week|month|year", "offset"? }` as a bound, counted in `timeZone` ("overdue": `{ "field": "due", "op": "lt", "value": { "unit": "day" } }`, ADR-0048). Sorting: `[{ "field": "due", "dir": "desc" }]`; ascending puts empty values last, descending first. Records: `{ type, id, version, projectId, createdAt, updatedAt, deleted, fields }`.

## Schema management (ADR-0019)

`GET /api/schema?project=ID` returns types with `description`, `core`, `projectDefault`, `searchable`, `displayField`, `thumbnail` (sources as set, or null) and `thumbnailSources` (the sources in use, ADR-0028) (and, for project-scoped types when a project is given, `enabled` and `enabledOverride`: the switch set for that project, `null` when it follows the type's default), fields with `label`, `description`, `required`, `unique`, `targets`, `values`, `settings` (choice labels, colors, hidden flags, decimals, currency, fps, `default`), `editable` (whether the reader may change the field on existing records: the role grants `edit` on the type and lists the field, or the reader is an administrator; with `project`, only studio-wide roles and that project's roles count; built-in fields are never editable; clients use it to decide which editors to offer, and writes are checked on the server regardless), and `statusLists` with labels, colors, and hidden flags.

Administrators only:

| Method and path | Body | Effect |
|---|---|---|
| `PATCH /api/schema/entity-types/:type` | `{ label?, labelPlural?, description?, core?, projectDefault?, searchable?, displayField?, thumbnail? }` | edits a type; `thumbnail` is a list of sources or null (ADR-0028) |
| `POST /api/schema/entity-types/:type/retire` / `restore` | | hides a type (data kept) / brings it back; base types cannot be retired |
| `PATCH /api/schema/entity-types/:type/fields/:field` | `{ label?, description?, required?, unique?, projectDefault?, settings?: { values?, targets?, decimals?, currency?, fps?, default? } }` | edits a field; choices are a full ordered list (add, relabel, recolor, hide; never remove); targets can only be added; `unique` is refused while duplicates exist; `default: null` removes the default; `projectDefault` only on project-scoped types (ADR-0031) |
| `POST /api/schema/entity-types/:type/fields/:field/retire` / `restore` | | hides a field (data kept) / brings it back |
| `PUT /api/schema/entity-types/:type/field-order` | `{ fields: [...] }` | puts these fields first, in this order |
| `PATCH /api/schema/status-lists/:key` | `{ label?, statuses? }` | statuses as a full ordered list, same rules as choices |
| `GET /api/schema/retired` | | retired types and fields |
| `PUT /api/projects/:id/entity-types` | `{ types: { key: true \| false \| null } }` | switches project-scoped types in a project (`null`: back to the type's default); base types stay on |
| `PUT /api/projects/:id/fields` | `{ fields: { "type.field": true \| false \| null } }` | switches fields of project-scoped types in a project (`null`: back to the field's `projectDefault`); always-used fields cannot be switched off (ADR-0031); answers with the schema for that project |

Field types: `text`, `longtext`, `url`, `email`, `color`, `number` (`decimals`), `percent`, `duration`, `currency` (`currency`, `decimals`), `timecode` (`fps`, value in frames), `checkbox`, `date`, `datetime`, `enum`, `multi_enum`, `status`, `entity`, `multi_entity`, `tags`, `file`, `image`.

Per-project fields (ADR-0031): fields of project-scoped types carry `projectDefault` (used in projects without a switch) and `alwaysOn` (`builtin`, `required`, `display`, `thumbnail`, `publish`, or null when the field can be switched); with `?project=ID` also `enabled` and `enabledOverride`. Switched-off fields are marked, not left out. In a project where a field is off, a create or update that names it (an explicit `null` and `compute` included) is refused with `field "x": not used in project P`, its default is not applied, and publishing leaves it out; stored values stay readable, filterable, and sortable. Undo reports such a field as a conflict. CLI: `coreline schema project-fields PROJECT_ID [--set type.field=on|off|default...]`, `schema update-field ... --project-default true|false`, `schema add-field ... --project-default false`.

Default values (ADR-0030): `settings.default` on any field but `file` and `image`, set when the field is added or with `PATCH` (`null` removes it). A literal value is checked and normalized like a written value (choices and statuses must be visible, linked records must exist); `{ "today": true }` (date), `{ "now": true }` (datetime), and `{ "me": true }` (entity and multi_entity: the creating user's linked record) are resolved on create. New records get the default of every field the create operation does not name (an explicit `null` stays empty), before the required check, the row condition check, and the journal event, and whether or not the user may edit that field. Unique fields take no default; a choice or status that is a default cannot be hidden. Schema export leaves out defaults that name records by id. CLI: `coreline schema update-field TYPE FIELD --default VALUE|null`, `schema add-field ... --default VALUE`, `create ... --tz ZONE`.

## Bulk edits and undo (ADR-0017)

| Method and path | Body | Returns |
|---|---|---|
| `POST /api/bulk/update` | `{ type, ids \| filter, set?, compute?, expectedCount? }` | `{ tx, matched, changed }`; 409 when the selection no longer holds `expectedCount` records; all or nothing |
| `POST /api/task-templates/apply` | `{ type, ids (1..500), template? }` (ADR-0058) | `{ tx, created, skipped: [{ id, reason }] }`; `tx` null when nothing was created |
| `POST /api/undo` | `{ tx, partial? }` | `{ tx, undone, conflicts }`; 409 with `details.conflicts` when fields changed again since (unless `partial`) |

`compute` maps fields to `{ add: n }` (numbers, percent, duration; dates by days), `{ append: [...], before? }`, `{ remove: [...] }` or `{ move: [...], before? }` (list fields: multi links, tags, multi choices; multi choices keep the field's order of choices, so `move` and `before` are refused on them), evaluated on each record's current value inside the transaction. Lists keep their order (ADR-0043): `append` adds the items not in the list yet, just before `before` or at the end; `move` moves the items that are in the list (others are ignored) just before `before`, or to the end when `before` is null, missing, not in the list, or moved itself. CLI: `coreline links TYPE ID FIELD [--add REF... | --add-filter JSON [--sort SPEC] | --move REF... | --remove REF...] [--before REF]`. At most 5,000 records per edit. `/api/batch` keeps requiring `version` on changes to existing records.

## Realtime (WebSocket, ADR-0010)

Connect to `/api/ws` with the session cookie (same host only) or `Authorization: Bearer <token>`. Messages are JSON.

| Direction | Message | Meaning |
|---|---|---|
| server | `{ t: "hello", seq, head, schemaVersion, unread }` | connected; `seq` is the server's journal position, `head` the journal's last event (a client holding a later `seq` is looking at a database that went back, ADR-0057), `unread` the user's unread notifications |
| server | `{ t: "notifications", unread }` | the user's unread notification count changed (ADR-0023) |
| client | `{ t: "sub", sub, type, filter?, sort?, since?, timeZone?, columns?, aggregates? }` | subscribe a view; `since` is the last `seq` the client applied (after a reconnect); `aggregates: { paths?: [...] }` asks for `aggregates_stale` (ADR-0048) |
| server | `{ t: "view", sub, seq, ids }` | the view's ordered ids at `seq` (at most 100,000) |
| server | `{ t: "delta", seq, changes: [{ sub, op: "upsert", id, record } \| { sub, op: "remove", id }] }` | apply by id; records carry only fields the user may see |
| server | `{ t: "seq", seq }` | journal moved, nothing changed for this client |
| server | `{ t: "reload", sub, code, reason }` | re-subscribe; `code` is `catch_up` (too many changes since `since`: records held are still visible to the user), `access` (permissions changed, the view can no longer be evaluated, or a review left the user's view) or `schema` (ADR-0057) |
| server | `{ t: "caught_up", sub, seq }` | after a `sub` with `since`: every record changed since then has been sent, so the client's records agree with its `seq` from here (ADR-0057) |
| server | `{ t: "schema", version }` | the schema changed; fetch `/api/schema` again |
| client | `{ t: "unsub", sub }`, `{ t: "ping" }` | `ping` gets `{ t: "pong", seq }` |
| server | `{ t: "columns_stale", sub, types?, ids? }` | after a delta: linked columns may have changed (records of `types`, or the view's rows `ids`), refresh visible rows with `/api/columns`. At most one per second per view: later ones are merged and sent when the second ends (ADR-0048). A view sorted through a path gets a new `view` (ids in the new order) when a record on the path changes |
| server | `{ t: "aggregates_stale", sub }` | with `aggregates`: a record the reader may see, of the view's type (in the view or not), of a type its filter goes through, or of a type reached through `aggregates.paths`, changed; also once after a subscription with `since`. Re-run the panel's `/api/group-counts` and the summaries' `/api/aggregate`. Carries no data; at most one per second per view. CLI: `coreline watch TYPE --aggregates '{"paths":[...]}'` |
| server | `{ t: "error", sub?, message }` | for example an invalid filter or a hidden field |
| client | `{ t: "review_sub", sub, type, id, field, since? }` | subscribe one review (ADR-0037, "Review" below); checked like `GET /api/review/...` |
| server | `{ t: "review", sub, seq, rows, deleted, shots }` | the whole review at `seq` (without `since`) |
| server | `{ t: "review_delta", sub, seq, rows, shots }` | rows changed after `since` or after the last message, by id (tombstones carry `deleted_at`), and new shots with signed URLs |
| server | `{ t: "pipeline", project }` | a project configuration was saved (ADR-0051): `project` is null for the studio defaults, else a project the user can see; read it again |
| server | `{ t: "users", ids }` | administrators only: these accounts changed (ADR-0054); read the users list or the account again |
| server | `{ t: "decks", decks }` after `hello`; then `{ t: "decks", upserted?, removed? }` | the user's Coreline Decks online (ADR-0050, below), then changes by `device` |
| client (agent) | `{ t: "deck", protocol: 1, device, name, version, commands, features?, software? }` | this connection is a Coreline Deck of its user (ADR-0050); sent again when its installed software changes (ADR-0052) |
| server (to a Deck) | `{ t: "command", id, kind, args, ttl }` | run a command; answer with `{ t: "command_result", id, ok: true, result }` or `{ t: "command_result", id, ok: false, error: { code, message } }` |

A review subscription ends with `reload` when the record leaves the user's view (also through a linked record its row condition names), or when permissions or the schema change. Its `since` is the `seq` of the last `review` or `review_delta` the client applied (review deltas of a batch come before that batch's `delta` / `seq`); it has no limit, since rows carry the seq of their last change, and a `since` beyond the server's journal gets the whole review. Shot URLs expire like other signed URLs: on a 403, read the review again with `GET`.

After re-subscribing with `since`, the client gets the new id list and upserts for the records in the view that changed after `since`; ids missing from the new list are gone.

## Coreline Deck commands (ADR-0050)

The web client acts on the person's workstation through the server: the browser never calls the agent on localhost.

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/me/decks` | | `{ decks: [{ device, name, version, commands, features, software, since }] }`: the signed-in user's Decks online now, oldest first. `features` lists optional abilities (`launch_entity`, ADR-0052); `software` is `[{ key, versions: [string \| null], configured? }]` from the Deck's last scan, or null for a Deck that does not report it |
| `POST /api/me/decks/commands` | `{ id?, device?, kind, args }` | `{ id, device, result }`: the Deck's answer |

`kind` is `launch` with `args { task: { type, id }, program?, version? }` (start a program of the task's project with the task, like the agent's `POST /launch`; without `program`, the project's only program that can start there), or with `args { entity: { type, id }, program?, version? }` for any other record of a project as the context (ADR-0052; only to a Deck that declared `launch_entity`, else 409 `deck_unsupported`) or `set_context` with `args { task: { type, id } }` (the agent's `PUT /context`). The task or record must be visible to the user (404 otherwise, and nothing is sent). A command goes only to the requesting user's own Decks: `device` names one, or is left out when exactly one is online. `id` (8 to 64 letters, digits, `-`, `_`) makes a retry harmless: a repeat of the same command within two minutes gets the first answer and is not sent again; the id reused for another command is 409 `conflict`.

Errors: 409 `deck_offline` (no Deck online, or `device` is not one of the user's online Decks), 409 `deck_choose` with `details.decks` (several online, no `device`), 409 `deck_unsupported` (the Deck did not declare that kind), 429 `rate_limited` (30 commands a minute per user, 4 waiting per Deck), 502 `deck_failed` with `details { code, message }` from the Deck (`not_installed`, `not_in_project`, `program_required`, `task_not_found`, `unreachable`, `timeout` (the server had stopped waiting, so nothing was started), `unknown_command`, `invalid`, `failed`; a `launch` result may carry `panel`, see the agent's `POST /launch` below), 502 `deck_gone` (the Deck disconnected first), 504 `deck_timeout` (no answer within 30 s for `launch`, 10 s for `set_context`). Commands are not journal events: they change no server data. The CLI has them as `coreline decks` and `coreline deck launch|context`.

The agent declares itself after each `hello` with `device` (a random id kept in `device.json` next to its config, per computer), `name` (`deviceName` in `agent.json`, else the host name) and the command kinds it runs. Its presence ends when its socket closes. The server ignores fields it does not know and sends only declared kinds; an agent answers an unknown kind with `unknown_command`.

## Coreline Deck releases and updates (ADR-0053)

Workstations download Coreline Deck and its updates from this server. A release is a set of uploaded files (through `/api/uploads`) with one version; a channel (`stable`, `beta`, ...: `[a-z][a-z0-9-]{0,31}`) points at one release.

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/deck/compat` | | public: `{ minimumVersion, requiredVersion, channel, feed, downloadPage }`. `minimumVersion` is the larger of the server code's minimum and the setting `deck.minimumVersion`; `requiredVersion` is the larger of that and the version a release was published with as required on the studio channel (ADR-0056); `feed` is `/api/deck/updates/<channel>/` or the setting `deck.updateFeed` (`{channel}` replaced) |
| `GET /api/deck/channel?device=&version=&name=&platform=&arch=` | | signed in (ADR-0056): `{ channel, assigned, version, minimumVersion, requiredVersion, feed, downloadPage }` for this Deck. `channel` is the workstation's assignment (`assigned: "device"`), else its user's (`"user"`), else the studio channel (`null`); an assigned channel is followed only while it serves a release at least as new as the studio channel's. `version` is what that channel serves; `requiredVersion` includes that channel's required release. `device` (8-64 letters, digits, `-`, `_`) and `version` are required; the workstation is recorded with its name, user, version, platform and time, for the admin list |
| `GET /api/deck/downloads?channel=` | | `{ channel, release: { version, notes, publishedAt, installers: [{ name, platform, arch, kind, size, url }] } \| null }`; the channel defaults to `deck.channel` |
| `GET /api/deck/updates/:channel/:name` | | the generic update feed electron-updater reads: `latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml` from the release the channel serves (`no-cache`); installers, macOS `.zip`, and `.blockmap` files by name from that release, else from any kept release (immutable). A single `Range` gets 206. Files in an object storage answer 302 to a presigned URL valid for an hour |
| `GET /api/admin/deck/releases` | | administrators: `{ releases: [{ id, version, notes, createdAt, createdBy, channels, files: [{ name, platform, arch, kind, size, sha256, fileId }] }], channels: [{ name, version, requiredVersion, updatedAt, updatedBy }], keep }`, newest release first |
| `POST /api/admin/deck/releases` | `{ files: [fileId], version?, notes?, channel?, mandatory? }` | 201 `{ release, published, pruned }`: creates the release, publishes it to `channel` when given (as required with `mandatory: true`), and prunes old releases |
| `PUT /api/admin/deck/channels/:channel` | `{ version, mandatory? }` | `{ channel, version, previous, requiredVersion, pruned }`: publishes a release to the channel, or rolls the channel back to an older one. `mandatory: true` makes Decks on that channel below this version update at once (ADR-0056); a later normal release keeps the requirement while it is not above it, an older one clears it. Promoting a beta release is publishing it to `stable` |
| `GET /api/admin/deck/assignments` | | administrators (ADR-0056): `{ studio, users: [{ user: { id, login, name }, channel, updatedAt, updatedBy }], devices: [{ device, name, user, version, platform, arch, lastSeen, channel }] }`: people and workstations put on a channel, and the workstations seen (newest first, at most 500; `channel` null: the studio channel) |
| `PUT /api/admin/deck/assignments` | `{ user \| device, channel }` | `{ user \| device, channel, previous }`: puts one person or one workstation on a channel; `channel: null` returns it to the studio channel. Exactly one of `user`, `device` (400 otherwise); an unknown user is 404 |

The feed, downloads and installers need a signed-in user (Deck sends its API key, a browser its session cookie). Release files must have been uploaded by the administrator creating the release and be in no other release; their names must be `latest*.yml`, `.exe`, `.dmg`, `.zip`, `.AppImage`, `.deb`, `.rpm`, or one of these plus `.blockmap` (400 otherwise). Without `version`, the version comes from the metadata files, else from the installer names (`coreline-deck-<version>-<os>-...`); every metadata file must carry that version and name only files in the release (400 with `details.missing`). A version that exists is 409, a file in another release 409, someone else's file 403. After each create and publish the newest `deck.keepReleases` releases (default 5) and every release a channel points at are kept; the others are deleted with their files. Creating, publishing and pruning write `_deck` journal events (`create` with `version` and `files`, `update` with `channel` and `version: [before, after]` and, when it changes, `required: [before, after]`, `delete`); channel assignments write `_deck` events with `assignment: [before, after]` and `user` or `device`. Settings: `deck.channel` (default `stable`, the studio channel: what Decks follow unless assigned another), `deck.updateFeed` (null: this server), `deck.minimumVersion` (null), `deck.keepReleases`. The CLI has it as `coreline deck release publish|list|rollback|promote` (`--mandatory`), `coreline deck channels`, and `coreline deck channel set|clear`.

How Deck uses this (ADR-0056): after sign-in it asks `GET /api/deck/channel` (a server without it: `/api/deck/compat`), then reads its channel's `latest*.yml`. At start it installs a newer release before its agent starts; while running it installs a required one at once and a normal one when no program is connected. It verifies size and sha512 from the metadata before replacing anything.

## Files and media (ADR-0013)

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/uploads/limits` | | `{ maxFileSize, dailyBytes, usedToday, remainingToday, maxActive, active }` for the signed-in user (`null` = no daily limit) |
| `POST /api/uploads` | `{ name, size, mime? }` | `{ id, received, size, chunkSize }`; 413 above the file size limit, 429 (`limit_exceeded`) past the daily volume or the number of unfinished uploads |
| `PUT /api/uploads/:id` | raw bytes, `Content-Type: application/octet-stream`, `Content-Range: bytes A-B/TOTAL` | `{ received }`; 409 with `details.received` when the chunk does not start where the server is |
| `GET /api/uploads/:id` | | `{ received, size }` (resume after a dropped connection) |
| `POST /api/uploads/:id/complete` | `{ sha256? }` | file with signed URLs; processing starts |
| `GET /api/files/:id` | | file (uploader or admin): `status` (`processing`, `ready`, `failed`), `kind`, size, duration, `skipped` (`too_large` when no previews were made on purpose), `originalDeleted`, `urls` (no `original` once it is deleted), `renditions` |
| `GET /api/records/:type/:id/files/:field` | | the file in a record's file field, with signed URLs (only if the reader may see the record and field) |
| `GET /api/media/:id/:kind?exp=&sig=` | | bytes, with HTTP Range; `kind` is `original` or a rendition |
| `GET /api/media/:id/zip/:exp/:sig/` | | a .zip file's members (ADR-0040): `{ members: [{ path, size }] }`. The signed base is the file's `urls.zip` |
| `GET /api/media/:id/zip/:exp/:sig/:path` | | one member, unpacked: the exact path, else the same path in any letter case, else the only member with that file name. Pictures and glTF by their type; everything else as `application/octet-stream`, `attachment`, with a `sandbox` CSP. 404 when not found, 403 for an expired or wrong signature, 415 for an encrypted, unknown or broken member, 413 above 512 MiB |

A file field is written as `{ "id": <file id> }` (only by its uploader or an administrator, unless it is already on the record) and read as `{ id, name, size, mime }`.

Counts per value (ADR-0048): `field` is a field or a path through single links (`entity:shot.sequence.status`); multi links, tags and multiple choices count a record once per value, and an empty value is the group `null`. Groups are ordered by value, empty last (`order: "count"`: largest first), and hidden records on a path count as `null`. `bucket` groups dates and date-times by `day`, `week` (Monday), `month` or `year` (the value is the period's first day; date-times in `timeZone`), and numbers by `{ "width": n }` (the value is the bucket's lower bound); a date-time needs a bucket. In the batch form (the Filters panel, at most 20 sections), `selection` is the section's own ticked values as a filter: section i counts the records matching `filter` and every other section's `selection`, so its own ticks do not narrow it; `total` is the number of records counted, each once; `key` defaults to the field (with `:bucket`); `limit` is 200 by default, at most 1,000, and `truncated` says groups were cut. Batch counts are cached per section and reader rule set until the journal shows a change to a type they depend on (at most 60 s; ADR-0048). CLI: `coreline group TYPE FIELD [--bucket day|week|month|year|WIDTH] [--filter JSON] [--tz ZONE]`, `coreline group TYPE --section JSON... [--filter JSON] [--tz ZONE]`.

Summaries (ADR-0048): `POST /api/aggregate { type, filter?, timeZone?, groupBy?: [path | { field, bucket? }] (at most 3), aggregates: [{ key?, op, field?, values? }] (at most 20), limit?, order? }` returns `{ count, values: { key: value }, groups?: [{ by: [v1, ...], count, values }], truncated }` over every record the filter matches (not a page), with the reader's permissions: hidden records are not counted, hidden fields cannot be summarized or grouped. `groups` (only with `groupBy`) holds one row per group at every level, level by level, children in the order of their parents; a row's level is `by.length`. `limit` (1,000 by default, at most 5,000) caps the first level and, under each kept parent, the next; `order: "count"` (largest first) works with one group level only. `values` goes with `percent` only, and `__proto__`, `constructor`, `prototype` cannot be keys. Operations: `count` (no field), `count_value`, `count_empty` (any field), `count_distinct` (groupable fields and lists, elements counted), `sum`, `avg` (numbers), `min`, `max` (numbers, dates, date-times, text), `earliest`, `latest` (dates, date-times), `breakdown` (status, enum, checkbox, text, color, link, lists: `[{ value, count }]`, most common first, at most 100), `percent` (status, enum, checkbox, with `values`: the share of the group's records with one of them, 0 to 100). `key` defaults to `field:op` (`count` alone for count). Fields and group levels are paths as in group counts. CLI: `coreline aggregate TYPE --agg FIELD:OP[:V1,V2]|count... [--group PATH[:BUCKET]...] [--filter JSON] [--tz ZONE] [--limit N] [--order value|count]`.

`GET /api/ui-settings` (every signed-in user): `{ settings: { "ui.projectNav", "ui.filterSections", "tasks.model" } }`, the settings screens are drawn from, limited to what the reader may see. `ui.filterSections` (ADR-0048) is the Filters panel's default sections per entity type, `{ "<type>": [{ "field": "<path>", "bucket"? }] }` (at most 20 per type); a reader gets only the sections they can count (visible, groupable, a fitting bucket), and a type left with none is left out. A new server's starter setup fills it for shots, assets, tasks, versions, playlists and notes; set it on another server with `PATCH /api/settings` (`coreline settings set`).

`tasks.model` (ADR-0058) names the task model: `{ "type": "task", "link": "entity", "step": "step", "name": "name", "status": "status", "start": "start", "end": "due", "dependencies": "upstream_tasks", "templates": { "type", "itemType" } | null }`; every key but `type` may be null or left out. Saving checks it against the schema (`link` and `step` single links, `name` text, `status` a status or choice field, `start` and `end` dates or date-times, `dependencies` a multi link to the task type itself, template types with their fields). A reader gets null when they may not see the task type, and null for fields and template types they may not see. A new server's starter setup fills it; elsewhere `coreline settings set 'tasks.model={...}'`. Step columns, rollups, templates and the Gantt read their type and field keys from it.

Server settings (ADR-0015, administrators only): `GET /api/settings` returns `{ settings, defaults }`; `PATCH /api/settings` with `{ "key": value }` changes them (`null` resets to the default) and returns `{ settings }`. Keys: `uploads.maxFileSize`, `uploads.dailyBytesPerUser` (0 = no limit), `uploads.maxActivePerUser`, `media.maxProcessSize` and `media.maxProcessDuration` (0 = no limit; larger files are kept without previews), `media.originals` (`keep` or `delete`), `media.deleteOriginalsAfterHours`, `ui.projectNav`, `ui.filterSections`, `tasks.model` (ADR-0058).

Renditions made by the media worker: video — `web` (H.264 MP4 with fast start, up to 1920 px), `poster` (JPEG), `scrub` (JPEG sprite; `renditions.scrub` has `frames`, `columns`, `rows`, `tileWidth`, `tileHeight`, `interval`: for hover scrubbing show frame `floor(x / width * frames)`); image — `web` (WebP up to 2048 px), `thumb` (WebP up to 480 px).

## Review (ADR-0037)

A review is Sight's FORMAT.md v1 rows (notes, drawings, the file's review state) on one `file` or `image` field of a record. Reading it needs the record and the field visible to you; writing also needs edit rights on the record and the field. What you cannot see answers 404, what you may only read answers 403 on writes. Stamps are integer milliseconds; row and shot ids are 16 hex characters (stored lower-cased).

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/review/:type/:id/:field` | | `{ target, file, rows, deleted, shots, seq, caps }`: `caps` lists what you may do with this review (`view`, `write`, `noteState`, `reviewState`, ADR-0039); `file` as `GET /api/records/:type/:id/files/:field` (or `null`), live `rows`, tombstones `deleted: [{ id, deleted_at }]`, `shots: { <shot id>: { file, url, mime, width, height } }` with signed URLs, and the journal `seq` of this snapshot |
| `POST /api/review/:type/:id/:field/merge` | `{ rows, deleted }`, at least one of them (another copy: Sight, a `.srev`, the phone app) | `{ changed, stats, seq }`: the rows the merge changed (tombstones carry `deleted_at`), `stats: { added, updated, deleted, unchanged }`, the event's `seq` or `null` when nothing changed. Authors are kept as given; ids that are not 16 hex characters are re-derived once, as Sight's import does |
| `POST /api/review/:type/:id/:field/rows` | `{ rows, deleted }` (the web client's write queue) | as `merge`, with the signed-in user as the author of new notes, replies, status events and review states; other ids are refused |
| `PUT /api/review/:type/:id/:field/rows/:rowId` | one row, with the client's own `created_at` / `updated_at` (a note: `data.edited_at`) | `{ row, changed, seq }`: the row **merged** with the stored copy, never replaced, so replies written at once all stay and a stale copy loses |
| `DELETE /api/review/:type/:id/:field/rows/:rowId?deletedAt=` | | `{ row, changed, seq }`: a tombstone (default stamp: now) that deletes only when it is later than the row's content |
| `GET /api/review/:type/:id/:field/export` | | a `.srev` package (FORMAT.md v1): live rows as `annotations`, tombstones as `deleted`, the pictures the live rows use as data URLs (JPEG / PNG; unreadable ones left out), `asset.id` `coreline:<server id>:<file id>` (a stable id of this server) with the original's `name` and `size`; 413 above 64 MiB, which an import could not take back |
| `POST /api/review/:type/:id/:field/import` | a `.srev` package (up to 64 MiB, 500 pictures) | `{ changed, stats, seq, shotsAdded, shotsSkipped }` as `merge`: everything is checked first (a refused import stores nothing), then the pictures are stored as shots (told JPEG or PNG by their bytes, others skipped; hex ids kept, others derived from the bytes) and the rows merged as `merge` does. Upload limits answer as for uploads (413, 429). A bundle (`sight-review-bundle`) of one clip is imported as that clip's package (ADR-0041); larger bundles and packages from a newer format version are refused |
| `PUT /api/review/:type/:id/:field/shots/:shotId` | `{ file }`: your own upload (`POST /api/uploads`) | 201 `{ created: true, seq }`, 200 when already linked to that file, 409 when the shot id is another picture; 403 for someone else's upload; 400 unless the file is a JPEG or PNG with its original stored |

Capabilities (ADR-0039): reading needs `view` (otherwise 404); a write is refused whole with 403 when a row it changes needs a capability you lack: the review state row needs `reviewState`, a note's `status` / `status_at` and state events (replies with `event`) need `noteState`, anything else needs `write` (also linking a shot). Limits: 10,000 rows per write, 1 MiB per row's `data` and 16 MiB in all (UTF-8 bytes of its JSON); text must not hold the NUL character or unpaired surrogates (PostgreSQL refuses them); bodies up to 16 MiB (`merge`, `rows`) and 2 MiB (one row). Every change is one journal event `_review` (entity id: the review's id, `changes: { target, rows: { <id>: [before, after] }, shots? }`). Files used as shots keep their originals when `media.originals` is `delete`.

### Review notes as note records (ADR-0042)

Each review note is mirrored into a note record (the setting `review.noteMirror`, checked against the schema when saved; the default fits the starter schema's `note` type) hung on the reviewed record, addressed to the people in its `notify` fields, so it reaches the inbox and notifications. Review replies become reply notes. The review owns the text, author, anchor and thread: changing those fields of a mirrored note, or deleting it, answers 400. A status change of a mirrored note is written to the review (needs `noteState`), and a note created with `reply_to` a mirrored note becomes a reply in the review (needs `write`); without the capability the whole batch answers 403. A `_review` event carries the links it made as `changes.notes: { "<row>" | "<row>:<reply>": [null, { type, id }] }`. Mirrored notes are read under the note type's own role rules: a role that must not see reviews (`review: []`) must not see their notes either, for example through `set: { "note_type": "internal" }` in the setting and a row condition on that role.

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/review/note-mirror` | | `{ active, problem, config }`: whether the mirror runs, and why not |
| `POST /api/review/:type/:id/:field/mirror` | | `{ seq, notes }`: every note of the review mirrored again (missing records made, owned fields rewritten); needs `write`; 409 when the mirror is off |
| `GET /api/review-notes/:type/:id` | | `{ type, id, field, row, reply }`: the review a mirrored note comes from; 404 unless you see the note and the review |

## Pipeline configuration and paths (ADR-0016)

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/pipeline?version=N` | | `{ format, version, config }`: the studio configuration (roots, keys, templates, software); `version` is null until one is saved; `?version=N` reads an earlier studio version (400 when it does not exist) |
| `PUT /api/pipeline` | `{ config, expectedVersion? }` (admin) | the saved document; 400 with `details.problems` when invalid against the schema or when it would break a project's override; 409 when `expectedVersion` is stale |
| `GET /api/pipeline/history` | (admin) | `{ versions: [{ version, createdBy, createdByName, createdAt }] }`: the last 50 studio versions, newest first; `createdByName` is the saver's name (null when unknown), `createdAt` an ISO timestamp. The project configuration screen pins to these |
| `GET /api/pipeline/projects/:id` | | `{ project, version, override }`: the project's changes (entries replace the studio's, `null` removes one; `base` pins the project to a studio version) |
| `PUT /api/pipeline/projects/:id` | `{ override, expectedVersion? }` (admin) | the saved override |
| `GET /api/pipeline/projects/:id/effective` | | `{ project, versions, pinned, config }`: what the project uses |

The **project configuration** (ADR-0051) is a project's effective configuration: the studio defaults (or the studio version the project is pinned to) with the project's override on top. Each `software.<key>` entry may list `plugins`, the plugins enabled for that program: `"coreline"` is Coreline's integration and is valid for `blender`, `houdini`, `maya`, `photoshop`, `premiere`, `substance_designer`, `substance_painter`. A missing `plugins` means `["coreline"]` for those programs and `[]` for others; an empty list disables every plugin; any other key is refused (400). `enabledPlugins(key, entry)` in `@coreline/shared` applies this rule. Every save sends `{ t: "pipeline", project }` over the realtime socket (below). The CLI has `coreline pipeline plugins SOFTWARE [--project ID] [--set A,B | --none | --default]`.
| `POST /api/paths/resolve` | `{ type, id, values?, templates?, project?, includeConfig? }` | `{ project, versions, context, values, templates: [{ key, kind, root, publishType, path, absolute: { windows, mac, linux }, missing, error }] }` |
| `POST /api/publishes/plan` | `{ type, id, template, values?, project? }` | `{ project, template, publishType, entityType, version, root, path, absolute, values, config }`: the next version of a publish template (or the given `values.version`); nothing is written |
| `POST /api/publishes` | `{ type, id, template, values: { ..., version }, size?, sha256?, frameRange?, description? }` | 201 `{ plan, record }` once the files are in place; 409 with `details.next` when that version exists |
| `POST /api/paths/parse` | `{ path, project, find? }` | `{ matches: [{ template, root, relative, values, records: { type: { id } \| null \| "ambiguous" }, found }] }` |

`resolve` collects the record's context (the nearest record of each type through single links, as the reader may see them), builds every template, and reports `missing` tokens for those it cannot build: missing entity tokens mean the template does not fit this record, missing free keys (`version`, `name`) mean the caller has to give them in `values`. `parse` reads a full path from any operating system (or a root-relative one) back into template values and finds the records they name; `find: "task"` also returns the tasks linked to those records.

The desktop agent's localhost API (header `X-Coreline-Agent-Token`; plugins from before the rename send `X-Cuetrack-Agent-Token`, also accepted, ADR-0035) does the file work on the artist's machine. A plugin running as the same operating-system user discovers it by reading `~/.coreline/agent.json` (`port`, `localToken`) when `CORELINE_AGENT_URL` and `CORELINE_AGENT_TOKEN` are absent, then calls `http://127.0.0.1:<port>` with that `localToken`. That is the same token as today: there is no second auth scheme, and requests that carry an `Origin` header or a `Host` other than loopback are still refused.

`POST /folders { type, id }` creates the folder templates that fit the record. `POST /workfile { type, id, template, values }` returns `{ path, version, template }` for the next work file version found on disk (its folder is created). `POST /workfile` with `latest: true` returns `{ path, version, exists: true }` for the highest version already on disk, or `{ exists: false }` when that next version would be 1; it does not create folders. `POST /publish { type, id, template, file, values?, description? }` copies a file or a `name.####.ext` sequence into the next publish version (never overwriting) and records it. The CLI has the same file work as `coreline folders`, `workfile`, and `publish` (the `latest` flag is the agent route, not a CLI command).

`POST /update { type, id, version, fields }` proxies one `POST /api/batch` update and returns that record. A 409 is passed through with the server's body, including `error.current`. The route does not write the agent's cache; sync applies the change.

`GET /meta/:type` is the panel's view of `GET /api/schema` (already filtered by the agent's API key): `{ key, fields: [{ key, label, type, statuses? }] }`. `statuses` (`{ key, label, color }`) is present only on `status` fields, and hidden statuses are omitted. The schema response is cached in memory and dropped when sync receives a `schema` event. An unknown type is 404. This is not schema editing.

`GET /context` reads `context.json` in the signed-in user's data folder next to the agent config (`users/<hash of server and user>/`, ADR-0033; next to `cachePath` when the config names one): `{ type, id }` as last written, or `{ type: null, id: null }` when the file is missing. `PUT /context { type, id }` writes that file with mode 600, returns `{ type, id }`, and sends `event: context` with `{ type, id }` on `/events` (also when the web set it through Coreline Deck, ADR-0050). The agent does not read `CORELINE_TASK_TYPE` or `CORELINE_TASK_ID` and does not overwrite the file from them. A plugin uses those variables only as the initial selection when the file is missing.

If `views` in the agent config is an empty array, the agent subscribes to one view and does not rewrite the file: name `my_tasks`, type `task`, filter `{ "field": "assignees", "op": "contains", "value": { "me": true } }`, sort `due` ascending. A non-empty `views` is left as written.

The agent also lists and starts software (ADR-0018): `GET /software` (every detected install) and `GET /software?project=ID` (each program the project uses, with `args`, `env`, installed versions marked allowed or not, `configured` when the agent config names a path, `available`, and `plugins: [{ key, loading }]`, ADR-0052). `POST /launch { app, project? | task? | entity?, version? }` starts the newest allowed version (or the one asked for). The child receives that program's `env` (the project variables), plus `CORELINE_PROJECT_ID`, for a task or any other record (`entity`, a record of a project, ADR-0052) `CORELINE_ENTITY_TYPE` and `CORELINE_ENTITY_ID`, and for a task `CORELINE_TASK_TYPE` and `CORELINE_TASK_ID` (each also under its old `CUETRACK_` name for one transition period, ADR-0035). A path set under `apps` in the agent config still wins; the project's `env` is applied anyway. The software a project uses is the `software` section of its pipeline configuration. The agent saves the last answer per project; while the server cannot be reached both routes use it, and a program from `apps` starts without project variables when nothing is saved (503 for the others). Coreline Deck's window (ADR-0049) is this list and this launch.

Plugins (ADR-0052): `plugins` lists the plugins the project enables for that program (`software.<key>.plugins`, ADR-0051; by default `coreline` for the programs Coreline integrates) with `loading`: `auto` (the launch adds it: Blender through `--python <plugins>/blender/deck_startup.py`, Maya `MAYA_SCRIPT_PATH`, Houdini `HOUDINI_PACKAGE_DIR`, Painter `SUBSTANCE_PAINTER_PLUGINS_PATH`, Designer `SBS_DESIGNER_PYTHON_PATH`, each prepended to the value from the environment and the project's `env`), `manual` (Photoshop and Premiere: UXP panels take nothing from the launch; Coreline Deck installs them through Creative Cloud's plugin installer, ADR-0056) or `unavailable` (no plugin folder with this agent, or a plugin key Coreline does not ship). The launch answer carries the same `plugins`, and `entity` next to `task`. When Coreline Deck runs the agent and the project enables the Coreline plugin for Photoshop or Premiere, the launch first waits for Deck to install a missing or outdated panel (ADR-0056, at most 20 s, and never later than 2 s before a web command's deadline), then starts the program anyway; the answer then carries `panel: { status, version, message }` with `status` `installed`, `failed`, `manual` (Creative Cloud must confirm the install), `unsupported` (no Creative Cloud installer, or a development run of Deck) or `timeout` (still installing; the program started without it). `GET /plugins?program=KEY[&project=ID]` answers `{ program, project, source, used, plugins }`: the plugins the project enables for the program (`used` false and `plugins` null when the project does not list it); without `project`, the project this agent last started the program in (`source: "launch"`; `project` null when none). The Photoshop and Premiere panels use it to say when Coreline is switched off for the project at hand. `GET /software?rescan=1` scans again. When the server says a project's pipeline configuration changed, `/events` carries `event: software` with `{ project }` (null: the studio configuration).

`POST /programs { id, program, version?, pid?, project?, task? }` registers a program connected on this workstation, for Coreline Deck's window (ADR-0047). `id` is a per-session id the plugin generates (1-64 letters, digits, `-`, `_`); `program` is the software key (`blender`, `maya`, `houdini`, `substance_painter`, `substance_designer`, `photoshop`, `premiere`); `version` is the host's version text (at most 64 characters); `task` is `{ type, id }`. When the task is in the agent's cache, its project replaces the `project` sent. The answer is `{ program: entry, heartbeatMs: 15000, expiresMs: 45000 }`; the plugin repeats the POST every `heartbeatMs` (that is the heartbeat, and it also carries a changed task), and an entry not refreshed within `expiresMs` is dropped. `DELETE /programs/:id` is the goodbye (`{ removed }`). `GET /programs` is `{ programs: [{ id, program, version, pid, project, task, startedAt, lastSeen }], heartbeatMs, expiresMs }`, oldest first. The registry is in memory, at most 64 entries (503 beyond that); after an agent restart the next heartbeats fill it again. `GET /events` carries `event: programs` with `{ upserted: [entry], removed: [id] }` on a registration, a changed field, a goodbye, or an expiry (not on a heartbeat that changes nothing), so the window opens `/events`, then reads `GET /programs`, and applies the events by `id`. Plugins do this through `Presence` in `integrations/common` (`client.js`, `coreline_common/presence.py`).

`POST /shutdown` (agent started by `apps/agent/src/main.ts`) answers 202 `{ stopping: true }` and then stops the agent; Coreline Deck uses it to stop an old detached agent (ADR-0033) that holds the port, and stops its own child by closing its stdin (ADR-0049). `GET /status` is `{ connected, seq, lastError, apps, version, owner, pluginsDir }`: `version` is the agent's package version, `owner` the hash of the server and user whose data it serves, and `pluginsDir` the folder launched programs load the Coreline plugins from (null: none, ADR-0052); Deck's tray shows online while `connected` is true. A path with a malformed escape is 400. The agent exits when the server refuses its API key with 401.

Step columns (ADR-0058): `{ "stepTasks": { "type": "task", "via": "entity", "step": "step", "fields": ["status", "assignees", "due"], "steps"?: [ids], "filter"?, "limit"?: 3 }, "key"? }` (key `task.entity:steps`) gives per row `{ "<step id>": [{ id, version, fields }], "": [...] }`: the records of `type` linking to the row through `via`, grouped by their `step` link (`""` for none), first created first, at most `limit` per step (1 to 20), with the requested fields the reader may see. One query per page through the reader's permissions; `id` and `version` let a cell edit the task with the usual conflict check. The client takes `type`, `via` and `step` from `tasks.model`.

Status rollups (ADR-0058): a status or choice field may carry `settings.rollup` = `{ "type": "task", "via": "entity", "field": "status", "rules": [{ "all": ["fin", "omt"], "then": "fin" }, { "any": ["ip", "rev"], "then": "ip" }], "else"?: "wtg", "auto"?: false }`, set with `PATCH /api/schema/entity-types/:type/fields/:field` `{ settings: { rollup } }` (null removes it; CLI `coreline schema update-field TYPE FIELD --settings '{"rollup":{...}}'`) and checked against the schema (a link from `type` to this type, a status or choice `field`, values that exist on both sides). The first rule that holds gives the suggestion: `all` when every linked record's value is in the list, `any` when one is; `else` otherwise; nothing linked, no suggestion. The column `{ "rollup": "<field>" }` (key `rollup:<field>`) gives per row `{ value, breakdown: [{ value, count }], total }` from the linked records the reader may see. With `auto`, the server follows the journal and writes the suggestion where it differs, as an ordinary journaled update with no actor; a hand edit stays until the next change of a linked record, and turning `auto` on writes nothing by itself.

Task templates (ADR-0058): records of the two types `tasks.model.templates` names (starter: `task_template` with `name`, `entity_type`, `condition` (a filter on that type as JSON, no relative dates), `auto`, `projects`; `task_template_item` with `template`, `name`, `step`, `upstream`, `order`, and any field that also exists on the task with the same key and type, copied as a default: starter `bid`, `priority`). `POST /api/task-templates/apply { type, ids, template? }` gives each record the tasks of the named template, or of the templates for its type whose `projects` hold its project (or are empty) and whose `condition` matches; a task per item unless the record already has one with that name and step, so applying again adds only what is missing; `dependencies` gets the tasks of the item's `upstream` items, new or existing. One batch with the caller's permissions (403 when they may not create tasks), undone with `POST /api/undo { tx }`; at most 5,000 tasks. Skip reasons: `not found` (missing or hidden), `no template applies`, `nothing missing`. `POST /api/batch` applies `auto` templates to the records it creates, in the same transaction, after them: conditions see the stored record (defaults included), `records` lists only the batch's own operations, and undoing the batch removes the tasks too. When the tasks cannot be written (the caller may not create them or set one of their fields, more than 5,000 at once) only they are dropped: the records are created and `templates.skipped` says why. Upstream items are created first whatever their `order`; a loop among a template's items keeps one direction. Templates are read as configuration, whatever the caller may see of them. Writes that would make `tasks.model.dependencies` loop (a task upstream of itself, through any chain of live tasks) are refused with 400 on every write path, restores and undo included; dependency writes on one task type take turns, so two at once cannot each close half a loop. CLI: `coreline tasks templates [TYPE]`, `coreline tasks apply-template TYPE --ids 1,2 [--template ID]`.

Columns (ADR-0020): `{ "path": "sequence.episode.code", "key"? }` reads a field up single links; `{ "summary": { "type": "task", "via": "entity", "op": "count" | "count_distinct" | "sum" | "avg" | "min" | "max" | "breakdown" | "list" | "latest", "field"?, "filter"?, "sort"? }, "key"? }` summarizes the records that link to each row (a pivot is `latest` with a filter, for example `step.code is anim`). Every record involved goes through the reader's permissions.

Thumbnails (ADR-0028): `{ "thumbnail": true, "key"? }` (key `@thumbnail`) gives `{ file, url, width, height }` or null per record, from the first of the type's sources that has a picture the reader may see. Sources, set with `PATCH /api/schema/entity-types/:type`: `{ "field": "thumbnail" }` (an image or file field of the record), `{ "link": "entity" }` (the thumbnail the linked record shows, two links deep at most), `{ "path": "entity:shot.thumbnail" }` (a file field up single links), `{ "latest": { "type": "version", "via": "entity", "field": "media", "filter"?, "sort"? } }` (the newest linking record with a file). `url` is a signed media URL of the `thumb` rendition, a video's `poster`, an image's `web` rendition, or a small JPEG, PNG, WebP, or GIF original. New types get an `image` field `thumbnail` unless created with `thumbnailField: false`.

## Saved views, search, activity (ADR-0021)

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/views?type=&project=` | | `{ views }`: the reader's own and shared views of a type, for the project and for all projects |
| `POST /api/views` | `{ entityType, project?, name, shared?, definition: { filter?, sort?, fields?, columns?, groupBy? } }` | 201 view; the definition is checked against the author's permissions |
| `GET /api/views/:id` | | view (`editable` says whether the reader may change it) |
| `PATCH /api/views/:id` | `{ name?, shared?, project?, definition?, version? }` | view; owner or admin; 409 when `version` is stale |
| `DELETE /api/views/:id` | | 204; owner or admin |
| `GET /api/search?q=&project=&types=&limit=` | | `{ results: [{ type, label, records: [{ id, display, project }] }] }`: every word in the display field, over searchable types the reader may see |
| `GET /api/activity?project=&type=&id=&before=&limit=` | | `{ events: [{ seq, tx, at, op, type, id, display, project, actor, changes }], nextBefore }`, newest first, as the reader may see them |
| `GET /api/journal?before=&limit=&actor=&type=&id=&project=&op=&from=&to=` | (admin) | `{ events: [{ seq, tx, at, actor: { id, login, name } \| null, entityType, entityId, op, projectId, changes }], next }`, newest first |

The journal audit view (`coreline journal`) is for administrators only in this version, so it shows every event and its `changes` exactly as stored, including retired types and fields and the system events: `_schema` (op `schema`, id = schema version), `_settings`, `_pipeline` (id = project, 0 for the studio), `_member` (id = project), `_view` (id = saved view), `_follow` (id = user). `actor` is a user id (null on events written by the server itself, such as field jobs); `id` needs `type`; `op` is one of `create`, `update`, `delete`, `restore`, `schema`; `from` (inclusive) and `to` (exclusive) are ISO timestamps on the event time. Newest first means by `seq`; with `from` or `to`, by event time and then `seq` (the time is the transaction's start, so the two orders can differ by the length of a transaction). `limit` defaults to 100, at most 500. `next` is an opaque cursor string, null on the last page: pass it as `before` for the next page. It is a `seq` on unfiltered-by-time pages and `<time>|<seq>` on time-filtered ones; `before` also accepts a plain `seq` (events before it). Impossible times and numbers beyond 2^53 are rejected with 400. Undo a transaction with `POST /api/undo { tx }`.

## Projects and members (ADR-0022)

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/me/projects` | | `{ projects: [{ id, display, fields }] }`: projects the reader is a member of and may see |
| `GET /api/projects/:id/members` | | `{ members: [{ user: { id, login, name, active }, roles, addedAt }] }`; 404 when the project is not visible |
| `PUT /api/projects/:id/members/:userId` | `{ roles? }` | `{ members }`; admin; adds the member, `roles` replaces their roles in this project |
| `DELETE /api/projects/:id/members/:userId` | | 204; admin; also removes their roles in this project |
| `POST /api/projects/:id/copy-settings` | `{ from, members? }` | `{ pipeline, entityTypes, fields, members }`; admin; copies the pipeline override, entity type and field switches, and optionally members with roles |

Filters and role rules accept `{ "myProjects": true }` as the value of `in` / `not_in` on a project link field or on the project type's `id`.

## Notifications (ADR-0023)

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/notifications?unread=&before=&limit=` | | `{ notifications: [{ id, seq, at, read, reasons, op, type, recordId, display, project, actor, changes }], unread, nextBefore }`, newest first, as the reader may see them |
| `GET /api/notifications/unread` | | `{ unread }` |
| `POST /api/notifications/read` | `{ ids? , all? }` | `{ unread }` |
| `GET /api/notification-rules` | | `{ rules: [{ key, label, kind, entityType, field, notify, values, enabled }], muted }` |
| `PUT /api/notification-rules/:key` | `{ label, kind: link_added\|mention\|watch_field, entityType, field, notify?, values?, enabled? }` | rule; admin; checked against the schema |
| `DELETE /api/notification-rules/:key` | | 204; admin |
| `PUT /api/me/notification-mutes` | `{ muted: [ruleKey or "follow"] }` | `{ muted }` |
| `GET /api/follows` | | `{ follows: [{ type, id, display }] }` |
| `PUT /api/follows/:type/:id` | | 204; 404 when the record is not visible |
| `DELETE /api/follows/:type/:id` | | 204 |

## Storage (ADR-0024), administrators

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/admin/storage` | | `{ default, storages: [{ name, files, bytes }] }` |
| `POST /api/admin/storage/check` | `{ storage }` | `{ storage, ok, ms }`; 502 with the reason when writing, reading or deleting fails |
| `POST /api/admin/storage/move` | `{ to, from?, limit? }` | `{ queued, moved }`: files moved by the worker (queued) or right away without one |

`GET /api/media/:id/:kind` answers with a 302 redirect to a short-lived presigned URL when the file is in an S3-compatible storage.

