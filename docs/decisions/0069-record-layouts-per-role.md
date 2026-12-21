# ADR-0069: Record page and create form layouts per project and role

- Status: accepted
- Date: 2026-12-16

## Context

ShotGrid parity plan B9, the follow-up to ADR-0065. ADR-0065 gave the grid a default view per project and role. The record page is still laid out per person in the browser (ADR-0034, `lib/record-layout.js`): header fields, the tabs and their order. There is no way for a coordinator to say "compositors see these fields first, grouped like this". The create form has the same gap.

ADR-0034 and rule 1 say that layouts shared across a studio are metadata and need their own server storage and ADR. This is that ADR.

Constraints:

- **Rule 3.** A layout names fields. A reader must never learn from it a field they cannot see.
- **A layout is not a permission.** Leaving a field out of a layout hides it from the page, not from the reader: they can still see it in a grid, through the API and in the record's history. Unlisted fields stay reachable on the page too (see below), so a layout never makes data look missing.
- **No free-form designer** (plan B9, ROADMAP). A layout is ordered lists: header fields, tabs, and named sections of fields.

## Options considered

1. **Reuse saved views and `view_defaults` (ADR-0065)**, a record layout being a view with a special definition.
   - Pros: no new table.
   - Cons: views are grid things (filter, sort, columns); `listViews`, the views menu, `fits`, sharing and the CLI would all learn to skip a second kind. A record layout has no name a reader picks from a menu.
2. **One table of layout slots that hold the layout itself.** A slot is a type, a project (or the studio), a role (or everyone) and a kind (`page` or `form`), with the layout as JSON.
   - Pros: one unique index keeps one layout per slot; no dangling references; resolution works as in ADR-0065.
   - Cons: one more table; the same layout used for two roles is stored twice (small).
3. **A server setting (JSON).**
   - Cons: settings are for administrators only, and there are no foreign keys to roles.

## Decision

Option 2.

### Data (migration 0027)

`record_layouts`:

- `entity_type`, `project_id` (null: studio-wide), `role_id` (null: everyone; `ON DELETE CASCADE`), `kind` (`page` or `form`);
- `layout` (jsonb), `set_by`, `set_at`;
- a unique index on `(entity_type, kind, coalesce(project_id, 0), coalesce(role_id, 0))`.

Additive, no backfill. The usual backup before migrating applies.

### The layout

```json
{
  "headerFields": ["status", "assignees"],
  "tabs": ["activity", "link:task:entity", "fields"],
  "sections": [{ "title": "Brief", "fields": ["description", "cut_in"], "collapsed": false }]
}
```

- `page` takes all three keys; `form` takes `sections` only. Every key is optional; a missing key means "as the page would lay it out without a shared layout".
- `tabs` are the record page's tab keys: `activity`, `fields`, or `link:TYPE:FIELD` for the records of TYPE that link here through FIELD.
- A field appears at most once across the sections. At most 30 sections, 200 fields in one section, 20 header fields, 50 tabs; a section title is at most 100 characters.
- On save, every field must be a field of the type that the person saving can see, and every link tab must name a type and a link field (targeting this type) that they can see. Unknown keys are refused.

**Fields a layout leaves out.** The record page shows them after the sections, in a collapsed "Other fields" group; the create form shows them in a collapsed "More fields" group. Required fields that a form leaves out are always shown in the form's first group, so a layout can never make a record impossible to create. This keeps a layout a presentation choice, never a way to hide data.

### Which layout a reader gets

As in ADR-0065, per kind: this project's slots before studio-wide ones, a slot for one of the reader's roles before the "everyone" slot, roles by key. The reader's roles in a project are their studio-wide and project assignments, directly or through groups.

There is no "unfit" case: the first candidate always wins, cut down to the reader's access. Fields they cannot see are removed from the header and the sections, a section left empty is removed, and a link tab whose type or field they cannot see is removed.

`GET /api/record-layout?type&project` returns `{ page, form, canSet }`, where `page` and `form` are `{ layout, role, project } | null`. One query reads the candidates of both kinds (the same two small indexes as ADR-0065), well inside the 100 ms budget. A page asks once when it opens. Layouts are not pushed live (rule 5 is about records; as with default views, a change shows the next time a page opens).

### Who may set layouts

A new role ability, `project_layouts`, works like `project_views` (ADR-0065): studio-wide it covers every project and the studio-wide slots; assigned in a project it covers that project's slots. Administrators, and holders of the built-in Administrator role in a project, may always set them. A separate ability, because arranging a record page and choosing a grid's starting view are different jobs a studio may give to different people.

- **`GET /api/record-layouts?type&project`**: the slots that apply on that page (the project's and the studio-wide ones), with the roles to choose from.
- **`PUT /api/record-layouts`** takes `{ entityType, project, role, kind, layout }`; `layout: null` clears the slot.
  - A person who sees fewer fields than the one who set a layout gets it cut down to what they see, in the list as anywhere. When they save over it, the stored entries they cannot see are kept: header fields and tabs at the end, a section's fields in the new section of the same title (or in a section of their own). So a project lead cannot erase, by accident, fields only an administrator sees. Clearing a slot clears it whole.
  - An unchanged save writes nothing (compared as jsonb).
- **`GET /api/record-layouts/check?type&project&user=ID`**: "view as user". It resolves the layouts someone else gets with *their* access, cut down again to the checker's own access, and lists the fields each layout shows the checker but hides from them. The same reach rules as ADR-0065: a project manager may check only people of that project, and anyone else reads as missing (404).

### Journal

Every set or clear writes a `_record_layout` event in the same transaction, on the slot's row id (a cleared slot keeps the id of the row it removed): `op` is `create`, `update` or `delete`, and `changes` holds `layout: [old, new]` and the slot (`entityType`, `kind`, `project`, `role`). The event goes to the administrator journal only: it names fields and is not a record event, so the reader's activity feed (ADR-0068) does not show it.

### Personal layout

The person's own stored layout (header fields and tabs, ADR-0034) still wins over the shared page layout, as with default views. A stored layout that the page wrote only because it applied the shared one does not count. The page offers "Use the shared layout" to go back. Sections have no personal form: the Fields tab always uses the shared sections.

### CLI (ADR-0012)

- `coreline layouts get TYPE [--project ID]`: what I get.
- `coreline layouts list TYPE [--project ID]`
- `coreline layouts set TYPE --kind page|form --layout JSON|@file [--project ID] [--role KEY]`
- `coreline layouts clear TYPE --kind page|form [--project ID] [--role KEY]`
- `coreline layouts check TYPE --user ID [--project ID]`
- `coreline roles set KEY ... --abilities project_layouts`

## Consequences

- A coordinator with `project_layouts` can give each role a record page and a create form, without an administrator.
- Renamed or deleted fields: a deleted field drops out when the layout is read (it is no longer in the schema). A layout is cleaned on its next save.
- The web client applies the page layout in its record page and edits slots from the page menu ("Shared layout for roles…"). The page reads its layouts once per open, kept 30 seconds in the browser so the inspector beside a grid does not ask for every record. The create form layout groups the fields of the "New …" dialog on the entity page; the schema tells the client whether the reader may create the type (`creatable`), so the button shows only where it can work. A record page's tab of linking records offers the same dialog with the link to the record already given, when the reader may also set that link field.
- A new project from a template (ADR-0063), and Copy settings, copy the source project's layout slots with its shared views (the `views` choice); a slot the target already has stays.
