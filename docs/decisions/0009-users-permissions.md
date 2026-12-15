# ADR-0009: Users, authentication, and permissions

- Status: accepted; the `is_admin` flag is replaced by the built-in Administrator role (ADR-0044)
- Date: 2026-10-27

## Context

M2 replaces the single `API_TOKEN` with people. AGENTS.md rule 3: permissions are enforced on the server, in the query layer, on every path, and a field a user cannot see must never appear in any response, event, or cache. Permission rules must use the filter language (rule 4). The owner knows ShotGrid permission groups well; the goal is the same power with less awkwardness.

## Decision

### Accounts and authentication

- `users` are system records, not schema-as-data entities: `id`, `login` (unique, case-insensitive), `name`, `email`, `password_hash`, `is_admin`, `active`, an optional link to a production record (`person_type`, `person_id`, for example a Person entity used in assignments), timestamps. Accounts stay outside the editable schema so a schema edit can never lock everyone out.
- Password hashing: scrypt from `node:crypto` (N=2^15, r=8, p=1, 16-byte salt, parameters stored in the hash string). The roadmap named argon2; scrypt is also memory-hard and accepted by OWASP, and being built into Node.js it needs no native module in the server image or the desktop agent. The hash string is versioned, so argon2id can be added later and old hashes upgraded on login.
- Sessions: random 256-bit token, stored hashed (SHA-256) in `sessions` with expiry and last-seen; sent as an `HttpOnly`, `Secure`, `SameSite=Lax` cookie for browsers and as `Authorization: Bearer` for scripts and the agent.
- API keys: per user, named, hashed like sessions, optional expiry, revocable. Scripts act as the user who owns the key.
- First run: `install.sh` creates the first admin with a generated password printed once. `API_TOKEN` is removed.
- The session cookie is `Secure` when `COOKIE_SECURE=true` (set it behind HTTPS). Cookie-authenticated writes rely on `SameSite=Lax` plus JSON-only bodies (cross-site forms cannot send `application/json`); an explicit CSRF token can be added with the web client.
- Login rate limiting: 10 failures per login and 200 per address in 15 minutes (a studio often shares one public address); constant-time comparisons; no user enumeration in error messages. Behind a reverse proxy the server must trust it to see client addresses (configured with TLS).

### Groups and roles

- `groups` contain users. Roles are assigned to users or groups, either system-wide or for one project.
- A role is a list of rules. A rule: entity type (or all), operations (`view`, `create`, `edit`, `delete`), optional row condition (a filter, which may use `{ "me": true }` as a value: it stands for the user's linked production record and matches nothing when the user has none), and optional field lists that narrow `view` and `edit` (`fields: { view: [...], edit: [...] }`; omitted means all fields).
- A user's permissions are the union of all rules from all their roles that apply in the scope. Admins bypass rules.
- No deny rules in MVP: union-only keeps the result easy to explain in the admin panel ("why can X see this?"). Revisit if studios need exceptions.

### Enforcement

- Field lists are per entity type, not per row: a field visible through any of the user's rules for a type is visible on every record of that type they can see.
- Rules are compiled per user into an in-memory `Permissions` object: for each entity type and operation, a combined filter (OR of the row conditions, `TRUE` if any rule has none) and the visible / editable field sets. The cache is keyed by user and invalidated by schema and permission events.
- `queryRecords`, `countRecords`, `groupCounts`: the view filter is ANDed into the SQL; filters, sorts, and groupings on fields the user cannot view are rejected as unknown fields; records are stripped to visible fields.
- Link paths in filters (`entity.sequence`) check view permission on every hop, so a user cannot probe hidden records or fields through a path.
- `applyBatch`: create checks `create` plus the row condition on the new values; update checks `edit` on the current row and on the result and edit permission per changed field; delete and restore check `delete`. Conflicts return only visible fields of the current record.
- Realtime (M3) and agent sync filter events the same way before sending.
- Audit: the journal already records actor and changes; an audit view filters it by the same view permissions.

## Consequences

- Every server read and write path takes a `Permissions` argument; there is no unchecked path except internal jobs that explicitly use a system context.
- The permission matrix test (role x entity x field x operation) and a "hidden field never appears" test run over every API route.

## Amendment (2026-12-15): where a person's access comes from

"View as user" (ShotGrid parity plan A7) shows an administrator what a person may see and change, and why.

- **`GET /api/admin/users/:id/access` adds two keys** next to the matrix. Both are for administrators only, as the endpoint already is:
  - `roles`: each role the person holds, `{ key, name, project, group }`. `project` is null for a studio-wide assignment. `group` is `{ key, name }` when the role comes through a group, and null when it is assigned to the person directly. With `?project=`, only the roles that count in that project are listed (studio-wide ones and that project's), as with the matrix.
  - `memberOf`: the ids of the projects the person is a member of (ADR-0022).
- **No change to how access is compiled.** The two lists are read next to the report, in separate queries. A role change between them is shown at the next refresh.
- **Web.** The user's page (`/admin/users/:id`) and the users list's Access dialog show the roles and projects, then per type the fields the person sees, may change and does not see, by label.
