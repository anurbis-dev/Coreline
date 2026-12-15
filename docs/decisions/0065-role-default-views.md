# ADR-0065: Default views per project and role

- Status: accepted
- Date: 2026-12-14

## Context

ShotGrid parity plan B9 and the owner's answer 5. Today a page's layout is personal. It is kept in the browser (ADR-0034) and can be saved as a view (ADR-0021).

A coordinator cannot give the compositors of a project one starting layout for the tasks page. The owner asked for:

- default views per project and role, stored on the server;
- a personal layout that still overrides the default;
- a way to check what a given person gets ("view as user");
- a role setting for who may set a project's default views. Until now that was the administrator.

The constraints:

- **Rule 3 (permissions).** A default view must not show a reader a field hidden from them. ADR-0021 already cuts a view down to what each reader can see, and flags a view whose filter goes through a hidden field (`fits: false`).
- **No free-form page designer.** Plan B9 rules it out on purpose: a default is an ordinary shared saved view.

## Options considered

1. **A flag on `saved_views` ("default for roles [...]")**
   - Pros: one table.
   - Cons:
     - nothing stops two views from claiming the same role in the same project;
     - one studio-wide view cannot be the default in one project only;
     - the project of the default and the project of the view get mixed up.
2. **A separate table of default slots**
   - A slot is one entity type, one project (or the whole studio), and one role (or everyone). It points to one shared view.
   - Pros:
     - a slot holds at most one view (a unique index);
     - the same view can fill several slots;
     - a deleted view frees its slots by cascade.
   - Cons: one more table.
3. **Defaults as a server setting (JSON)**
   - Cons:
     - no foreign keys, so a deleted view leaves a dangling id;
     - settings are for administrators only, and this must be a role ability.

The ability to set defaults could live in role rules (a rule on a pseudo type) or in a new list on the role.

- A rule on a pseudo type would put something that is not about records into the record rules. Every reader of rules would have to skip it.
- A list on the role is plainer.

## Decision

Option 2, plus a list of abilities on roles.

### Data (migration 0026)

- **`view_defaults`** has `entity_type`, `project_id` (null: studio-wide), `role_id` (null: everyone; `ON DELETE CASCADE`) and `view_id` (`ON DELETE CASCADE`). It also has `set_by` and `set_at`.
  - A unique index on `(entity_type, coalesce(project_id, 0), coalesce(role_id, 0))` keeps one view per slot.
- **`roles.abilities`** is a `text[]` that defaults to empty. Known abilities live in code (`ROLE_ABILITIES`). The only one today is `project_views`: the holder may set default views.
  - With a studio-wide assignment, that covers every project and the studio-wide slots.
  - With a project assignment, it covers that project's slots only.
  - Administrators may always set defaults. So may a holder of the built-in Administrator role assigned in one project, for that project (it has full access there, ADR-0044).
- Both changes are additive and need no backfill. The usual backup before migrating applies.

### Which view a reader gets

The page's type and project decide the candidate slots. Candidates are ordered this way:

1. this project's slots before studio-wide ones;
2. a slot for one of the reader's roles before the "everyone" slot;
3. among the reader's roles, by role key, so the order is stable. "View as user" shows which slot won.

The reader's roles in a project are their studio-wide assignments plus that project's assignments, directly or through groups. The built-in admin role counts like any other role.

A candidate is skipped when the reader cannot use its view:

- the view is no longer shared;
- the view belongs to another project;
- the view does not fit the reader (its filter goes through a field hidden from them, ADR-0021).

The first usable candidate wins. A reader gets the view cut down to the fields they can see, as with any shared view.

`GET /api/views` returns the result as `default: { view, name, role, project } | null` next to `views`. That costs one more query per call: the candidates and the reader's roles are read in one statement over two small indexes (`view_defaults_slot`, the role assignments of one user), well inside the 100 ms read budget. The response also says whether the reader may set the page's defaults (`canSetDefaults`, one more indexed query over the reader's role assignments), so the menu offers the manager items without a request that would be refused.

### Setting and listing (people who may manage)

- **`PUT /api/view-defaults`** takes `{ entityType, project, role, view }`. `role` is a role key or null for everyone. `view: null` clears the slot.
  - The view must be shared, of that type, and of that project (or of none).
  - A studio-wide slot only takes a studio-wide view.
- **`GET /api/view-defaults?type&project`** returns the slots that apply on that page: the project's slots and the studio-wide ones. It also returns the roles to choose from, with their names.
- **Journal.** Every set or clear is journaled in the same transaction as a `_view` event on the view it concerns, with `changes.default: [old slot | null, new slot | null]`. Replacing view A by view B in one slot writes two events: one on A (slot to null) and one on B (null to slot).
  - When a view is deleted, its slots go by cascade. The view's own delete event records the deletion.

### "View as user"

`GET /api/view-defaults/check?type&project&user=ID` is for people who may manage that project's defaults. A manager of one project may check only people of that project: its members, or holders of a role assigned in it. Administrators and studio-wide managers may check anyone. Anyone else reads as a missing user (404), and a caller who may not manage gets 403 before any lookup, so the check does not tell who exists.

It resolves the default for the given person with *their* access and returns:

- the winning view and slot;
- the candidates skipped for them, each with its reason (`unshared`, `project`, `unfit`);
- the fields the view shows the checker but hides from that person.

It does not sign in as the person and does not return any of their records. It answers "what will they get", without impersonation.

### Personal layout

The web page opens the default view when two things hold:

- the address names no view;
- the person has no layout of their own stored for that type.

Otherwise the person's layout wins, as asked. The views menu marks the default view and offers "Open default view", so a person who changed things can go back.

A layout the page stored only because it applied a default (`fromDefault` in the stored page config) does not count as the person's own. The page resolves the default again on every open, per project, so the person sees a changed default or another project's default. Their first change of the layout (or leaving the view) makes it their own.

### CLI (ADR-0012)

- `coreline views default list TYPE [--project ID]`
- `coreline views default set TYPE --view ID [--project ID] [--role KEY]`
- `coreline views default clear TYPE [--project ID] [--role KEY]`
- `coreline views default check TYPE --user ID [--project ID]`
- `coreline roles set KEY ... --abilities project_views`

### Journal of role abilities

A role save that changes its abilities is journaled as a `_role` event with `changes.abilities: [before, after]`, in the same transaction. Saving role rules was not journaled before this ADR (it bumps the permissions version only). That older gap is left as it is here: only the new column is journaled.

## Consequences

- A coordinator with `project_views` in a project can give each role a starting layout without administrator help. Who holds that ability is set per role.
- No layout data is copied: a default points to a view. Changing the view changes the default for everyone who has not made their own layout.
- A person with their own stored layout keeps it even after a default is set. This is the owner's "personal overrides". They reach the default through the menu.
- Several roles with defaults in the same project resolve by role key. A role order (priority) can come later if real projects need it. The check makes the conflict visible.
- **Rule 5 (realtime).** Default slots are not pushed live. A page reads its default when it opens, and a change takes effect the next time a page opens.
