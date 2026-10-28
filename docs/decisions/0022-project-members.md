# ADR-0022: Project members, "my projects", and starting a project from another

- Status: accepted
- Date: 2026-10-28

## Context

Studios think in teams per project: an artist works on two shows out of twenty and expects to see only those. Before this decision, the only way to express that was a project role assignment per user and project, and there was no "my projects" list for the frontend's start page. Studios also start most projects from a previous one and want its configuration and team carried over.

## Decision

- **Membership is separate from roles.** A `project_members` table records who works on a project (who added them and when). Membership by itself grants nothing; roles decide what members may do.
- **`{ "myProjects": true }` in filters.** Role rules (and ordinary filters) may use `{ "field": "project", "op": "in", "value": { "myProjects": true } }`, or `{ "field": "id", ... }` on the project type. It resolves to the reader's memberships when the filter is validated, in the same place as `{ "me": true }`. It is accepted only with `in` / `not_in` on fields that mean projects. A studio-wide role such as "artist sees the projects and tasks of their projects" is one rule, not one assignment per project.
- **Project roles stay as before** (role assignments with a project). The members API manages them together with membership: adding a member with `roles` replaces that user's roles in the project, removing a member removes them.
- **Permissions refresh.** Membership changes bump the permissions version, so compiled access (which now carries the user's project list) and realtime views are refreshed like after any role change.
- **Journal.** Membership changes are `_member` events on the project; copying settings writes a `copied_settings` change, a `_pipeline` event for the copied override, and a `_schema` event when entity type switches are copied (clients reload the schema).
- **Starting from another project.** `POST /api/projects/:id/copy-settings { from, members? }` copies the latest pipeline override (paths, software, pinning), the per-project entity type switches, and optionally members with their project roles. Records are not copied: templates of shots or tasks are a separate, later feature if the owner wants it.
- **API and CLI.** `GET /api/me/projects`, `GET /api/projects/:id/members`, `PUT|DELETE /api/projects/:id/members/:userId` (admin), `POST /api/projects/:id/copy-settings` (admin); `cuetrack projects mine|members|add-member|remove-member|copy-settings`.

## Consequences

- Administrators can give a whole studio one artist role and manage access per project by membership only.
- Admins see every project; "my projects" for them is still their memberships, so the start page stays short.
- Groups as project members (a whole department) are not supported yet; group role assignments per project still work for that.
