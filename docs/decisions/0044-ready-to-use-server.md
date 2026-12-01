# ADR-0044: A new server starts ready to use

- Status: accepted
- Date: 2026-12-01

## Context

A fresh database held only the built-in `project` type. The starter schema (`templates/production-schema.json`, ADR-0036) was applied only by running `coreline schema import` or `tools/dev/setup-backlog.mjs`, there were no roles, and "administrator" was a hidden flag on the account (`users.is_admin`, ADR-0009), not something visible next to the other roles. The owner asked for a server that starts with:

- an Administrator role that may do everything, and one base user holding it;
- the basic production entities with the fields without which the system makes no sense: project, playlist, step, task, version, asset, note, people, user groups, departments, plus what ShotGrid's base set adds;
- Department as its own entity, and starter roles Artist, Lead / Supervisor, Producer / Coordinator (owner's choices).

No server other than the owner's PC holds data, and that database was empty, so the starter schema could change without an upgrade path.

## Options considered

1. **Administrator stays a flag and is only shown as a role in the UI.** Two sources of truth: the role list and the flag can disagree.
2. **Administrator becomes a built-in role and the flag goes away.** One concept. Administration through a group follows for free, like ShotGrid's "Admin" permission group.
3. **Starter content applied by the install scripts (install.sh, devcontainer, start-local.ps1).** Three places to keep in step, and a bare `node apps/server/src/index.ts` would still start empty.
4. **Starter content applied by the server on its first start.** One place, every way of running the server.

## Decision

Options 2 and 4.

**Administrator role.**
- Migration 0018 adds `roles.builtin` and creates role `admin` ("Administrator", rules `*` with every op, `builtin`). It gives every `is_admin` user a studio-wide assignment, drops `users.is_admin`, and adds the SQL function `user_is_admin(uid)`.
- A user is an administrator when they hold the role studio-wide (`project_id IS NULL`), directly or through a group. `User.isAdmin` is computed from that wherever a user row is read (`USER_COLUMNS` in `auth.ts`), so `compileAccess` and every `isAdmin` check are unchanged.
- Assigned in one project, the role is an ordinary role: its rules give full access to that project's records and no administration (schema, users, settings).
- The role cannot be edited (`PUT` is refused). Changes that could leave no active administrator run in `PermissionService.keepingAnAdmin`: one transaction under an advisory lock that refuses the change if no active administrator remains. These are removing a studio-wide admin assignment, removing a group member, and the user `PATCH` (demote, deactivate). There are no delete routes for groups or roles.
- `isAdmin` in `POST`/`PATCH /api/admin/users` stays as a shortcut for the user's own studio-wide assignment, so `coreline users update --admin` and the admin panel checkbox keep working. Demoting someone who is an administrator through a group leaves them one.

**Starter content on first start** (second step of this decision, see `docs/STATUS.md` for its state).
- `ensureStarterSetup()` runs after `ensureBuiltins()` in the server and in `create-admin-cli`. On a fresh server (no entity type other than `project`, no role other than `admin`) it imports the starter schema and notification rules, creates the starter roles from `templates/roles.json`, and creates department records through the journaled write path. A server that already has a schema is left alone, so the setup never re-applies over an administrator's edits.
- `department` becomes a global entity type (`name`, `code`, `color`). `person.department` becomes a link to it instead of an enum: an enum an administrator extends breaks the next template import (ADR-0036), and departments are studio data, not schema.
- Starter roles: `producer` (full data access in my projects), `lead` (view my projects; create and edit tasks, versions, playlists, notes, published files), `artist` (view my projects; edit status and description of my tasks; create versions, notes, published files and edit their own). All three may view people, steps and departments. They are ordinary roles an administrator edits.
- `create-admin-cli` creates `admin`, assigns the Administrator role and links a Person record.

## Consequences

- One place answers "who is an administrator": the role's assignments, visible in the admin panel.
- Every user read computes `user_is_admin`. It is one indexed `EXISTS` per user row; the session lookup reads one row per request.
- An administrator cannot lock everyone out by removing assignments, group members or accounts. A direct database edit can still do it; `create-admin-cli` or SQL recovers.
- Tests that list role assignments see the `admin` assignment of the user created with `isAdmin`.
- The frozen pre-ADR-0036 template upgrade test no longer applies (`person.department` changes type), and no server runs that schema; the new template is frozen instead.
