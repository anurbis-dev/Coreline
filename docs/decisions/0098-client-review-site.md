# ADR-0098: Client review site

- Status: accepted
- Date: 2026-12-25

## Context

The owner asked for a client site (2026-12-25): "Можно сделать клиентский сайт. По аналогии с шотгридом". This replaces the earlier "later" answer for gap #13 / B10 of `docs/plans/shotgrid-parity.md`. Email is not wanted yet ("Е-мейл не надо пока").

A studio sends work to people outside the studio, such as a director, an agency or a producer. These people:

- look at a set of versions the studio picked;
- write notes, sometimes drawn on the frame;
- approve a version or ask for changes.

They must never see anything else: internal notes, other versions, task data, people, money, or other clients.

How others do it, and what to keep:

- **ShotGrid Client Review Site.** The studio sends a playlist with "Send to client". Client accounts are separate, billed accounts that see only the playlists sent to them. A separate, simple site plays the versions; clients write notes and annotations and set a version status ("Approved" / "Changes requested"). Client notes come back marked as client notes, and the studio decides which of its replies go back to the client. Worth keeping: the playlist is the unit you share, and the client site is a separate, simple product. Awkward: a second app with its own look, a separate login domain, and status changes that are hardcoded to the version status list.
- **Frame.io.** Review links (no account, optional password and expiry) and "share with reviewers" (accounts). Per asset: comments with drawings and one approval status. Worth keeping: one decision per item per reviewer, shown to the studio at once. Awkward for us: link-based guests are hard to revoke one person at a time and leak through forwarding.
- **ftrack Review.** Client review sessions with invitees, each invitee's approve / require changes per version, and a realtime session. Worth keeping: the decision is per invitee and the studio sees who decided what.

What exists in Coreline:

- **Accounts, sessions, temporary passwords** (ADR-0009, ADR-0054).
- **Compiled access.** `Access` is compiled per user and passed to every read and write path: queries, counts, files, the review screen, realtime and the Deck. Rows are limited by a filter and fields by a set (ADR-0009).
- **Playlists are data** (ADR-0043): any record with an ordered `multi_entity` of records that have a media field.
- **The review screen** (Sight, ADR-0038 to ADR-0042): its notes are mirrored into note records.
- **Automation rules** (ADR-0087) run on journal events.

## Options considered

### Who a client is

1. **A studio account with a "client" role.** Nothing new to build, but one wrong rule (a `*` rule, a group that also holds a studio role, an administrator flag) shows the whole studio to an outsider. Every studio route stays reachable and depends only on row rules. Too fragile for people outside the company.
2. **Signed links without an account (guest access).** Easy to send, but hard to revoke for one person, leaks when forwarded, and gives no identity for decisions. Kept out of scope (see "Guest links later").
3. **A separate account kind, `client`** (chosen). A client's access is never compiled from roles. It is built only from what is shared with the client's groups. A client session reaches only a short list of routes.

### What is shared

1. Single records picked one by one. Fine-grained, but tedious, and nothing tells the studio which set a client is reviewing.
2. **Container records** (chosen): a record whose ordered list field holds the items, a playlist by default (ADR-0043). Sharing the container shares its items, and the items follow the list as it changes. Which containers, items and fields count is a setting, so nothing names `playlist` or `version` in code (rule 1).

### How a client's reads are limited

1. **Filter the client routes only.** Simple, but any studio route a client session reaches leaks.
2. **Row rules with `related` nodes** ("a version in a playlist shared with me"). These are live, but row rules do not accept `related` nodes, and the realtime hub and the JavaScript evaluator would have to handle them in every path.
3. **An `Access` built from explicit id lists** (chosen). On each request, the client's scope is read: shared containers, their items, and their projects. It becomes an `Access` whose rows are `id in [...]` per type and whose fields are the configured lists. Every path that takes an `Access` is limited without knowing about clients. In addition, a route allowlist turns away every studio route. These are two separate layers.

## Decision

### Accounts

- **`users.kind`**: `studio` (default) or `client` (migration `0042_client_review`).
- **A client is never an administrator.** `user_is_admin()` ignores client accounts, and so does `rowToUser`. Assigning a role to a client, or adding a client to a studio group or to project members, is refused. The admin user PATCH refuses `isAdmin: true` for a client.
- **No API keys and no local sign-in for clients.** `authenticate` ignores a client's API keys, creating one is refused, and local sign-in refuses a client login. Scripts and Decks are studio tools.
- **Enforced by the database too.** Triggers refuse a client account in `role_assignments`, `group_members` and `project_members` (SQLSTATE `CL001`, answered 400), refuse a studio account in `client_group_members`, and refuse any change of `users.kind`.
- **Invite link instead of email.** An administrator creates a client with a name and a login (email is optional and stored for later) and gets a one-time link: `/client/invite#<token>`.
  - The token is in the fragment, so it never reaches server logs or a `Referer` header. It is stored as a SHA-256 hash in `client_invites` and works for 72 hours (as ADR-0054's temporary passwords).
  - Opening the link asks for a new password. `POST /api/client/invite/accept { token, password }` sets the password, uses up the token and starts a session.
  - A new invite for the same account replaces the old one. The administrator copies the link and sends it themselves. A client who forgets the password gets a new invite.

### Client groups and shares

- **`client_groups`**: a named group of client accounts in one project, such as "Acme, project Moon". A group holds members (`client_group_members`) and shares (`client_shares`: the group and a container record, who shared it, when). A client may belong to several groups and projects.
- **A share names a container record of the group's project**: its type is one of the configured container types, and the record exists, is not in the Trash, and belongs to that project. Unsharing deletes the share. Moving the container to the Trash hides it from the client at once (the scope only reads live records), and restoring it brings it back.
- **Journal.** Every change to a group, its members or its shares writes a `_client_group` event (entity = the group) in the same transaction. Account changes (create, invite, deactivate) are `_user` events as today. An event never holds a token.

### What a client sees: `client.sharing`

A setting, data like `review.noteMirror` (ADR-0042), checked against the schema:

```json
{
  "containers": [{ "type": "playlist", "items": "versions", "fields": ["code", "date", "description"] }],
  "items": { "version": { "fields": ["code", "description", "media", "thumbnail", "version_number", "frames", "first_frame", "last_frame", "fps"] } },
  "project": { "fields": ["name"] }
}
```

- `containers[].items` must be an ordered `multi_entity` with one target type, and that type must be listed in `items`.
- **Which fields can be shown.** The listed fields must be stored fields: not query, formula, finance or link fields (a link names a record outside the share, and a formula or query field could read a hidden one). The exceptions are the container's own items field, and the built-ins (id, project, created and updated time) that every reader sees.
- A field that no longer exists or no longer qualifies is left out when the setting is read, so a schema edit never widens what clients see.
- Later slices add `items[type].decision` (the field a client's decision writes, see "Decisions") and the note settings.

### The client's `Access`

`PermissionService.accessFor` builds a client's access from the scope, never from roles:

- **Scope** (one SQL round per request; not cached, because clients are few and the scope follows list edits at once):
  - live shared containers of the client's groups;
  - their items: the listed ids of the configured item type, which are live and in the same project;
  - their projects.
- **Rows**: `id in [...]` for each container type, item type and the project type. Every other type, and every operation but `view`, is denied (decisions are added in a later slice).
- **Fields**: built-ins plus the configured lists. A type the client cannot see is missing from `access.schema`, so paths and filters through it fail as unknown, as for any reader.
- **Review**: `view` on the visible file and image fields of items. Write capabilities come with notes in a later slice.
- `myProjects` is the projects of the client's groups.

Because every server path takes an `Access` (ADR-0009), a client who reaches a path by mistake still sees only their scope. A client cannot reach anything by guessing ids: a record outside the id lists does not exist for them.

### The allowlist

On the HTTP API, a client session reaches only these routes; any other answers 403 `client_account`:

- `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/password`;
- `/api/client/*`, the client site's own API;
- `GET /api/records/:type/:id/files/:field`, which returns signed media URLs through the client's `Access`. Media under `/media/...` is reached only by a signed URL, as today.

Later slices add the review routes in client mode, by name. A route that does not exist answers 404 before the check, which tells nothing. A client socket on `/api/ws` is refused with 403 until the client channel exists (slice 5). Studio realtime, the Deck channel, agent sync, search, the activity feed, record history, notifications, exports, views and dashboards are all unreachable.

### Client API (this slice)

- `GET /api/client/home`: the client's projects (configured project fields) and, per project, the shared containers (configured fields, item count, when shared).
- `GET /api/client/containers/:type/:id`: one shared container and its items in list order (configured fields). Answers 404 when the container is not shared with the client, whether or not it exists.
- `POST /api/client/invite/accept`: no session needed, rate-limited like login.

### Administration (this slice: REST and CLI; screens in slice 2)

- `GET|POST /api/admin/clients`: list and create client accounts. Create answers with the invite link.
- `POST /api/admin/clients/:id/invite`: a new link.
- `POST /api/admin/clients/:id/revoke`: deactivates the account, ends its sessions and invites, and closes its sockets.
- Deactivating through the users screen works too. It writes a `_user` event, and the realtime hub checks sessions again at once.
- `GET|POST|PATCH|DELETE /api/admin/client-groups[/:id]`, `PUT|DELETE …/members/:user`, `PUT|DELETE …/shares/:type/:id`.
- **"Send to client"** from a record is the same share call (slice 2).
- Administrators only for now. A "client manager" role ability can come later if producers need it.
- CLI (ADR-0012): `coreline clients list | create LOGIN --name N [--email E] | invite LOGIN|ID | revoke LOGIN|ID | sharing`, `coreline client-groups list [--project ID] | show ID | create PROJECT_ID --name N | rename ID --name N | delete ID | add ID LOGIN|ID | remove ID LOGIN|ID | share ID TYPE RECORD_ID | unshare ID TYPE RECORD_ID`. `create` and `invite` print the full `link` (server address plus the path).

### Decisions and notes (slice 4, decided here; refined by ADR-0099)

ADR-0099 settles the details: client notes are note records written directly by the server (not review rows through the mirror), a `client_notes` thread table says which client group reads them, and the client author lives there (a client is not a person). Annotations come in the next slice.

- **A decision is a field value, not new logic.** `client.sharing.items[type].decision` names an enum or status field of the item type (for example a new `client_status`: Approved / Changes requested), and its values come from the field.
  - A client's decision writes that field through `applyBatch` with the client's `Access`: edit on shared items, that one field only.
  - The write is journaled with the client as the actor and `source: "client"`.
  - Studio automation rules (ADR-0087), such as "when client_status becomes Approved, set status to Approved", react to it. No status is hardcoded.
- **Per-reviewer history.** The journal keeps who decided what. The client site shows the latest decision and who made it in the client's own groups.
- **Client notes are note records with a marker.** They go through the note mirror (ADR-0042) and carry `author_user` (the client account, a new built-in on mirrored notes) and a configured `audience` field: `client` or `internal`.
  - A client reads only notes with audience `client` on items shared with them. Those are their group's notes, and studio replies that the studio marks "visible to client".
  - Internal notes and people links are never in a client's scope.
  - Annotations come with the review screen's client mode (Sight's annotator). Those shots are stored as review shots (ADR-0041) and read through the same scope.

### Revocation

- **Account**: `revoke` or deactivation ends sessions and invites in one transaction with a `_user` event. The hub closes the account's sockets (ADR-0054), and the next request answers 401.
- **Group membership, a share, or the container moved to the Trash**: the next request no longer sees it, because the scope is read per request. In slice 5, a client socket recomputes its scope on `_client_group` events and on changes to shared containers, and sends removals.

### Client site (slices 2 and 3)

- **A separate entry**: `/client`, its own small shell in `apps/web` with its own routes. These are `/client` (projects and shared playlists), `/client/:type/:id` (the playlist), `/client/:type/:id/review/:item` (the review screen in client mode) and `/client/invite`.
  - It is not the studio app with parts hidden: it loads no studio modules beyond the review screen and shared helpers.
  - It is neutral-branded (the studio name from settings, later a logo) and desktop first. On a phone the list and the player stack.
  - All strings go through i18n, and every state follows `docs/ui-states.md`.
- **The review screen in client mode**: the item strip comes from the shared container. Notes are the client's own audience, and nothing links back into the studio app.

### Threat model

| Threat | Answer |
|---|---|
| A client guesses record or file ids | Rows are `id in` the scope on every path. A file URL is signed only for a visible field of a visible record. Negative tests cover queries, files and the client routes. |
| A client calls a studio route | The allowlist answers 403, and the route would still use the client's `Access`. |
| A misconfigured role or group exposes the studio | A client's access never reads roles. Admin is impossible for a client, and role, group and member assignment is refused. |
| A field leaks through a formula, query or link field | Such fields cannot be listed in `client.sharing`. |
| Realtime, Deck or agent sync | Client sockets are refused until the client channel exists (slice 5). That channel uses the client's `Access` and its own message set. |
| A stolen invite link | It is one-time, expires in 72 hours, is replaced by a new invite, and lives in the fragment. The administrator can revoke the account. |
| Brute force | The login rate limits (ADR-0009) apply to invite accept too. |
| Webhooks and the activity feed | They go to studio readers and targets only. A client's changes appear there as the client's actions. |

### Guest links later

A signed, expiring link to one shared container would create, on first open, a temporary client account with a typed name. That account would belong to an ad hoc client group with only that share, and could be revoked by deleting the group. Everything above then applies unchanged: scope, allowlist, notes and decisions with an identity. It needs no second access path.

## Slices

1. **This PR** (`stage/p42-client-site`): migration, account kind, client groups and shares, `client.sharing`, client `Access`, the allowlist, the client API (home, container, invite accept), admin REST, CLI, and negative tests.
2. **Studio admin screens**: client accounts (create, copy the invite link, revoke), client groups and their members and shares, "Send to client" on a container record, a "shared with" chip on the record.
3. **The client site shell**: invite, sign-in, projects, playlists and the item list with thumbnails, and read-only playback in the review screen's client mode.
4. **Decisions and client notes with annotations**: studio marks on the version, and automation through the decision field.
5. **Realtime for clients** (a client channel with scope recomputation) and the studio's live view of client actions.
6. **Later**: guest links, email invites, branding, a client manager ability.

## Amendment 2026-12-25: studio screens (slice 2)

Decided while building slice 2 (`stage/p43-client-admin`), by ShotGrid, Frame.io and ftrack practice. No server change was needed: the screens use the slice 1 calls only.

- **One admin section, "Clients"** (`/admin/clients?project=ID`), after Roles. It has three blocks: client accounts, the client groups of one project (a project picker, kept in the address), and "What clients see". ShotGrid keeps client users with the other people; a separate section here keeps a client from ever being mistaken for staff. The users list still shows client accounts, with a "Client" badge and a link to this section in place of the studio actions. Client accounts are left out of the studio group and role assignment pickers (the server refuses them anyway).
- **Accounts.**
  - Each account shows one state badge: an invite link waiting (until when), signed in, "Needs a new link" (never signed in and no link waiting: it expired, was used or was replaced), or access revoked.
  - Create (name, login, optional email, optional first group) and "New invite link" both show the link once, in the same "shown once" dialog as a new API key: Copy, closed only with Done. The server keeps only the hash, so a lost link is replaced, never shown again.
  - Replacing a link that is still waiting asks first, because the link already sent stops working.
  - "Revoke access" is the revoke call (deactivate, end sessions and the link). "Restore access" activates the account again through the user PATCH; a client without a password then needs a new link.
  - Edit changes the name and email only.
- **Groups.** Each group shows its clients (revoked ones marked), what it shares (record names linked to the record, the date, Unshare with a confirmation) and a record that is in the Trash or deleted, as "hidden from clients". Clients are chosen as check boxes. Rename and Remove are offered; Remove confirms with what the clients lose.
- **"Send to client"** is one dialog for the record page and the grid. As in Frame.io's share dialog, it shows who has access and changes it in place:
  - It lists the client groups of the records' projects (headed by project when the selection spans several), each with its clients.
  - A group is checked when it shares every record it can take, half-checked when it shares some (left alone unless clicked), and unchecked to unshare. A record is only ever shared with groups of its own project.
  - A group can be created in the dialog by name, checked at once. Its clients are added in the admin section, so creating accounts stays in one place.
  - Save makes the share and unshare calls one by one, then reads the groups again. The toast says what happened ("Sent to Acme", "No longer shared with Beta"), and a partial failure stays in the dialog with what failed and the boxes as they are now.
  - The groups are read fresh when the dialog opens, with "Loading client groups…" after 300 ms.
- **Entry points.**
  - On a container record's page, a head button next to the star: "Send to client" when no group shares the record, "Shared with Acme" or "Shared with 2 groups" (the names in its tooltip) when some do, as ShotGrid's "shared with" indicator. On a phone the icon alone.
  - In the grid, "Send to client…" in the row menu and in the batch bar for the selection, at most 100 records.
  - All of them show only for administrators, and only when the type is a container of the resolved setting.
- **"What clients see"** shows the resolved setting: per shareable type, its list, the fields clients see of it, of the listed type and of the project, plus what the server left out (`problems`).
  - Edit offers, as check boxes, the types that have a stored list of links to one project type (one list per type), and only the fields a client may read. Links, computed and finance fields are never offered, which mirrors `clientReadable`.
  - "Reset to default" sets the setting back to the studio default.
- **Live updates.** The accounts block is drawn again on the `users` realtime message (an invite accepted, a revocation anywhere). Group and share changes made elsewhere (another administrator, the CLI) show at the next load: the dialog reads them fresh when it opens, and the admin section after each of its own changes. The studio's live view of client activity is slice 5.

## Consequences

- A second kind of account. Every new studio route is closed to clients by default (the allowlist), and every path stays limited by the client's `Access`.
- The client scope is read on each client request. That is a few queries against indexed tables, fine for the number of clients a studio has. It should be measured if a studio ever has hundreds of client sessions open at once.
- Studio screens that list users show the kind, so a client is never mistaken for staff.

## Amendment: the client site shell (slice 3, 2026-12-25)

How the site at `/client` is built, and why. Decided by ShotGrid's Client Review Site and Frame.io's review pages: a separate, simple product that opens on "what was sent to me", plays one item at a time with the list beside it, and never shows a way into the studio's tools.

### A separate entry, not the studio app with parts hidden

- **`client.html`.** The server sends `client.html` for every page path under `/client` (`isClientSitePath` in `apps/server/src/web.ts`) and `index.html` for everything else. It loads `client-main.js` and the client site's components (`apps/web/src/components/client/`), Sight's 2D viewers, and shared helpers (`lib/api.js`, `lib/router.js`, `lib/format.js`, `lib/client-site.js`, the i18n layer, the password inputs). No studio page, the studio socket, the browser store (IndexedDB) or the studio session module is loaded. The look is the studio app's default (dark) tokens from `app.css` plus `styles/client.css`; a person's studio theme does not apply.
- **Who lands where.** The studio shell sends a client account to `/client` (to a `next=/client/...` page when it signed in from one), so a client who signs in at `/` never sees a studio page. The client shell sends a studio account to `/`, except on the invite page, which says that accepting signs this browser in as the invited client instead (so an administrator can check a link).
- **Pages.** `/client/login` (the same `POST /api/auth/login`; after it, only a client page is a valid `next`), `/client/invite#<token>`, `/client` (home), `/client/:type/:id` (the container) and `/client/:type/:id/review/:item` (the player). A session that must set a new password sees only a password page first (ADR-0054). The token leaves the address once the invite is accepted.
- **States** (docs/ui-states.md): every page has a waiting label that appears only after 300 ms, an error with Retry that tells a server error from an unreachable server, an empty state, and "Not available" for anything not shared (the server's 404 says the same for a missing record). The invite page tells a missing or malformed link, a used / expired / replaced link (the server does not say which, by design), a password that breaks the rule (the link still works), too many attempts, and an unreachable server ("nothing was changed; the link still works") apart.

### The review screen in client mode

- **Sight's own player, not `ct-review` with flags.** The studio review screen depends on the studio socket, the schema API, link names, record pages and the review store's routes (`/api/review/...`), none of which a client may reach, and a mode flag across its 1,200 lines would be easy to get wrong in a way that leaks. The client player (`ct-client-review.js`) mounts the same Sight image and video viewers and video bar. What both frames wire the same way (the bar's DOM, the video hooks, the play button) moved into `apps/web/src/ui/sight-player.js`, which `ct-review.js` now uses too, so the client plays exactly what the studio plays.
- **Read-only in this slice.** No annotator: the viewers get a stub (`readOnlyAnnotator`) with the file's frame rate. The file comes from `GET /api/records/:type/:id/files/:field` with the client's access; the player streams the `web` rendition, else the original, and asks for new signed URLs once when a URL expires. 3D models say that they cannot be played on the review site yet (they open since ADR-0102). Slice 4 replaces the stub with Sight's annotator over a client review store on `/api/client/...` routes, and fills the side panel's `data-slot="client-feedback"` with the decision and the client's notes.
- **Layout.** Desktop: the player with its bar (back to the list, "n / total" with previous and next, the item's name, "Play through"), and a side panel with the item's shared fields and the list with thumbnails. Below 48rem the panel goes under a 16:9 player. Keys: Space plays and pauses, ← and → step a frame, ↑ and ↓ open the previous and next item. "Play all" on the list starts the first item with play through on (`?all=1`): the end of a video opens the next item.
- **No realtime yet.** Pages read when they open; an item removed from the list since then answers "No longer in this playlist". Slice 5 adds the client channel.

### Client API additions

Through the client's own `Access`, as everything else:

- `types` in `GET /api/client/home` and `GET /api/client/containers/:type/:id`: per type shown, `{ label, labelPlural, displayField, fields: [{ key, label, type }] }`, where `displayField` is null unless the client may see it and `fields` are the visible fields that are not built in, in schema order. The site names records and labels fields from it, and plays an item's first visible file field (else its first image field), as the studio's screening does (ADR-0043).
- `thumbnail` on each container item: the type's thumbnail sources (ADR-0028) through the client's access, so a source through a type the client cannot see (a version showing its shot's picture) is skipped; signed URLs for this response only.
- `cover` on each shared container on home: the thumbnail of the first of its first four items that has one.

No CLI command is added: a client account has no API key (see "Accounts"), and the administrators' `coreline clients` and `coreline client-groups` cover what the studio does. The e2e check creates the client, the group and the share with them.


## Amendment: the client channel (slice 5, 2026-12-25)

No new data model, so this amends ADR-0098 rather than taking ADR-0100.

### A separate channel of views, not the studio socket with filters

Client accounts get `/api/client/ws` (`apps/server/src/realtime/client-channel.ts`), owned by the realtime hub and fed by its event pump in the same serialized order, but sharing no message set with `/api/ws`. A client subscribes to the client site's three views by name (`home`, `container` with a type and id, `feedback` with an item), never to an entity type, a filter, a review or a Deck. `/api/ws` still refuses client accounts, and the client channel refuses studio accounts.

Considered: the studio socket with the client's `Access` (the id-list rows of slice 1). It would deliver record deltas, but the client site does not show records. It shows composed bodies: thread notes filtered by `client_notes` and the audience, decisions with "who" reduced to the client's own group, containers with items taken from the scope. Rebuilding those rules on the client, or adding thread and decision logic to the studio hub's message set, would put the leak-sensitive rules in two places.

### Server-side bodies, keyed diffs

Each view is the body its REST route returns, built by the same code (`clients/views.ts`, which the routes now use too, and `FeedbackService.clientFeedback`) with the client's access read at that moment. The channel keeps comparison keys of what it last sent per view. On a batch it builds the view again and sends only the parts that changed, by key (`packages/shared/src/client-live.ts`: `meta`, `project:ID`, `shared:TYPE:ID`, `item:ID`, `note:ID`, plus `order`). The browser applies them with the same module (rule 5: no refetch). The safety property is simple: a socket never carries what a GET would not, because it is the GET's body. Two things in a part are not counted as a change: `updated_at`, which every write of a hidden field moves, and a URL signature, which moves every hour. So a socket does not reveal when the studio edited something hidden.

### Cost (performance budgets)

A batch is filtered first: only events of the shown types (container, item and note types, `_client_note`) in one of the client's projects, or studio-wide ones (`_client_group`, `_user`, `_settings`, `project`, schema), concern clients. A batch that concerns nobody costs one cached settings lookup. For a client account the batch concerns, the scope is read once per account and batch, and each view body is built once per account (its tabs share them). A view the batch's events cannot touch is skipped: for example, a container view is skipped when only items outside its list changed. Delivery measured in the browser check: about 30 ms from the studio write to the client page. Clients are few (ADR-0098), so a per-client rebuild is within the 300 ms delivery budget. The thing to watch is a home with many shared containers (covers are thumbnail reads).

### Revocation and pruning

`_user` events check client sessions again at once: a revoked, deactivated or signed-out session closes with 4401, also on the hub's 60-second recheck. A rebuilt view that is no longer visible (unshare, group removal, item off the list, container or project in the Trash) sends `gone`, and the subscription ends. Media becoming ready (the `files` notification) rebuilds home and container views for new thumbnails.

### Reconnect and states

The client GETs return `seq` (the journal head, read before the body). The page subscribes with it. The server answers `same` when no event that may concern the client happened after it, checked after building the view and without an upper bound, so nothing is missed between the read and the hub's position. Otherwise it sends the body whole, which the page applies in place. The client never hears a bare journal position (no `seq` in `hello` or `pong`). This limits, but does not remove, what a client can learn about studio activity: a `seq` in a GET or a view still shows that the journal moved, and a full body instead of `same` shows that something possibly concerning it happened. Neither carries content the client may not see; we accept that. In the browser (`apps/web/src/lib/client-live.js`, one socket per tab): "Connecting…" and "Reconnecting…" show in the header only past 300 ms, "Offline" only after a 10-second grace, and nothing shows while live. Backoff runs from 1 to 30 s, with an immediate retry on `online` and when the tab is shown. A 4401 close, or an upgrade refused without a hello, asks `/api/auth/me`, and a 401 shows the signed-out page.

### CLI

No new HTTP capability: the channel serves only the client site. Revocation (`coreline clients revoke`) already disconnects. `RealtimeHub.stats().clients` counts client sockets for monitoring. A CLI listing of connected clients can follow with an admin route if the owner wants it.


## Amendment 2026-12-25: sharing is a field of the playlist (supersedes "Client groups and shares" and slice 2's "Send to client")

### Owner decision

> "Send to client вообще не нужна как отдельная кнопка. В шотгрида это работает через плей листы которые привязаны к клиентскому сайту."

There is no separate "Send to client" button. In ShotGrid a playlist is put on the Client Review Site by a property of the playlist itself, and everything else follows from that.

### Decision

- **The flag is ordinary schema data.** `client.sharing.containers[]` gains `flag`: a stored checkbox field of the container type (not built in, not computed; json or column storage). The starter template adds `playlist.client_review`, "Show on client site", a filterable checkbox, and a "Show on client site" section in the playlist Filters panel. Because it is a field, it is set wherever a field is: a grid cell, the record page, bulk edit, an automation rule, the CLI and the API, each under the setter's own role and field permissions. Its change is an ordinary journaled record update (rule 2), so slice 5 (client realtime) sees it as a change to a container like any other.
- **Who sees a container**: every client group of the container's project, while the container is live, the flag is on, and the flag field is used in that project (a field switched off in a project shows nothing there, because nobody there can see or clear it). The scope function keeps its interface (`loadClientScope` → `ClientScope` with `containers[].groups` and `sharedAt`): `groups` is now every one of the client's groups in that project, and `sharedAt` is when the flag was last turned on (the latest create or update event that changed it), else the record's creation time.
- **No per-group targeting now.** ShotGrid practice: a playlist on the Client Review Site is visible to the client users of that project; studios that review with several companies on one project keep separate projects or separate playlists, and the companies never see each other's notes. Coreline already keeps notes per group (ADR-0099 threads stay per group), so two companies on one project see the same playlists but not each other's notes. A per-group restriction can come later as a second, optional field on the container (for example a multi-link to client groups, empty meaning all), without changing the scope's interface.
- **A client can never write the flag.** A client's access edits nothing but the decision field of a visible item (ADR-0099), and `resolveSharing` refuses a decision field that is a container's flag.
- **`client_shares` is retired.** Migration `0045_client_site_flag` adds the flag field to each configured container type that lacks it (a `_schema` event, like a field added in the admin panel), turns the flag on for every container that every client group of its own project shared (one `update` event per record, by the account that shared it first, dated when it was first shared so the client site keeps its "shared on" date, `source: "migration"`; containers in the Trash too, so a restore brings them back). A container shared with only some groups of its project is not flagged, because the flag would show it to the others (another company): it leaves the client site, and the migration logs a WARNING naming it so an administrator ticks the box or moves it to its own project. Narrowing is the safe side of a security change; writes `flag` into a stored `client.sharing` that predates it (a `_settings` event), and drops the table. If the flag's key is taken by a field that is not a live stored checkbox, the migration stops with a message when shares are waiting for it (nothing silently leaves the client site), and skips the type otherwise. The journal is untouched: the old `_client_group` events with `shareAdded` / `shareRemoved` stay as history. The table was not the journal, so dropping it does not break the "never delete journal events" rule; the pre-migration backup (`deploy/install.sh`) keeps it.
- **Who can tick it.** Before, only administrators shared. Now anyone whose role may edit the field can, by design (the owner wants it to be an ordinary field). A role that grants edit on all playlist fields therefore grants putting a playlist on the client site; a studio that wants it narrower lists the playlist fields that role may edit, leaving out "Show on client site". The migration does not change roles.
- **An existing `client_review` checkbox is adopted.** If a studio had made its own live checkbox with that key on a container type, the migration and the default setting use it as the flag. No template before this one had it, so this only affects a hand-made field; the ADR notes it rather than adding a second key.
- **A duplicate starts off the client site**: copying records (`data/duplicate.ts`) never copies a container's flag, so a working copy of a client playlist does not show its new versions to clients.
- **What is on a project's site** for administrators is `GET /api/admin/client-site?project=` (the scope's own rules, including the field switch), shown in Admin › Clients and by `coreline clients site --project ID`.
- **Removed**: the "Send to client" head button, row-menu and batch-bar actions and dialog (`send-to-client.js`), the shares list and Unshare in Admin › Clients, `PUT|DELETE /api/admin/client-groups/:id/shares/:type/:record`, `ClientGroup.shares`, and `coreline client-groups share|unshare`.
- **Admin › Clients** keeps accounts, groups and "What clients see". The group block shows, read only, "On the client site": the project's containers on the site (first 50 per type, each linked to its record), and says how to change it. The "What clients see" editor shows each container's flag and, when the type has several stored checkboxes, lets the administrator choose one; a type with none is not offered and says it needs one. A stored flag that no longer qualifies is shown as a problem to fix, never replaced by another checkbox.
- **Cost** (rule 6): the scope adds one indexed query per container type (`project_id`, flag) and, for `sharedAt`, one `events_entity` lookup per visible container (newest first, stopping at the first change of the flag). Feedback paths skip `sharedAt`, and a container summary reads the project's containers once for all its items.
- **CLI.** `client-groups share|unshare` would now be misleading (a group no longer has its own shares), so they are removed and answer with a usage error that points to `coreline clients site TYPE ID [--off]`: a thin wrapper that reads the flag's key from the setting (an administrator call, so the wrapper is for administrators) and sets it through `/api/batch`. The generic `coreline update TYPE ID --version N --set client_review=true` works too.
