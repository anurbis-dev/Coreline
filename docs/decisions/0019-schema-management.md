# ADR-0019: Schema management, project entity types, and more field types

- Status: accepted
- Date: 2026-10-28

## Context

The schema could only be created, not edited. The admin panel (M4) needs to:

- rename and reorder fields;
- change required, unique, choices, and statuses;
- remove things safely.

The owner also asked for:

- one studio-wide list of entity types, with each project enabling the types it needs;
- base types (project, task, version, note) that can never be disabled;
- the field types ShotGrid has that Cuetrack lacked;
- excluding entity types from global search.

## Options considered

1. **Hard deletes of types and fields.** Simple, but one click destroys production data, and journal events would point at fields that no longer exist.
2. **Retire and restore.** A retired type or field disappears from the schema, but its table, column, or JSON values stay. Restoring brings it back with its data. Purging retired items for good can be added later as a separate, deliberate admin action with a backup step.

For project entity types:

1. **A separate schema per project.** Very flexible, but breaks cross-project views, and every query would need a project.
2. **One studio schema, with per-project switches.** This is what ShotGrid's "project tracking settings" does.

## Decision

### Retire and restore, not delete

- Retired types and fields are hidden from the schema and from every API answer. Their data stays.
- `core` types and the built-in `project` type cannot be retired.
- Built-in fields (`id`, `project`, timestamps) cannot be retired.

### Editable everything

Entity types: label, plural label, description, `searchable`, `displayField`, `projectDefault`, `core`.

Fields:

- label, description, required, position (order);
- choices of enum and multi_enum fields;
- link targets: they can be added; a promoted single-target link cannot gain targets, because its column has no type;
- decimals, currency, and fps;
- `unique` (per project, or studio-wide for global types).

**Choices and statuses** are edited as a full ordered list:

- they can be added, relabelled, recoloured, reordered, and hidden;
- they cannot be removed, because records may hold them;
- a hidden choice stays valid on existing records and is not offered in pickers.

**Unique fields:**

- Making a field unique first checks existing values; duplicates block the change and are listed.
- Uniqueness is enforced in the write path by checking inside the write transaction, so a clash is a clear validation error.
- A partial unique index backs the check up against races.

### Project entity types

- `project_entity_types (project_id, entity_type, enabled)` overrides the type's `projectDefault`.
- `core` types are always enabled. Global types (not project-scoped) are not switched per project.
- A disabled type keeps its records but takes no new records in that project.
- `GET /api/schema?project=ID` marks each type with `enabled`, so clients show only what the project uses.
- Changes are schema events, so open views reload.

The starter schema marks task, version, and note as `core`. Being core is data (a flag on the type), not code (rule 1). Episodes are off by default; projects that use them switch them on.

### Search settings per type

- `searchable` (default true) includes or excludes a type from global search.
- `displayField` names the field that represents a record in search results and link pickers. The default is the first of `name`, `code`, or the first text field.

### Field types added after comparing with ShotGrid

| Type | Stored as | Notes |
| --- | --- | --- |
| `email` | text | validated, trimmed |
| `color` | text `#rrggbb` | lower case |
| `currency` | number | `settings.currency` (ISO code), `decimals` |
| `timecode` | whole frames | `settings.fps`; shown as HH:MM:SS:FF by clients |
| `multi_enum` | JSON list of choice keys | kept in the field's choice order |
| `image` | file reference | images only; for thumbnails |

`number` gains `decimals`: values are rounded to it, and 0 means whole numbers (ShotGrid's int and float in one type).

The types are grouped into families in `packages/shared/src/schema.ts` (text, number, choice, list, file). Storage, filtering, sorting, and the write path branch on the family, so a new type is one entry there.

Not added, because they are covered differently:

- query and summary fields: linked columns and summaries, a separate ADR;
- calculated fields: computed fields, later;
- footage: a timecode at 16 fps per foot covers it;
- "entity type" fields: an `enum`.

## Amendment 2026-12-24: how durations read and are typed

A `duration` value is stored as seconds (unchanged). Until now the web client showed and edited the raw seconds.

- **Display** follows Jira's time tracking: units largest first, zero units left out, a space between: `1h 30m`, `45m`, `1m 30s`, `0m`, `−1h`. Hours are the largest unit: a working day is a studio setting (the workload model's hours per day), not part of the value, so Jira's days and weeks would misread a bid. Linear has no time durations (its estimates are points). Unit suffixes come from the catalog (`duration.unit.*`).
- **Input** takes what people type: `1h 30m`, `1h30m`, `90m`, `1.5h`, `1,5h`, `1h30`, `1:30` (hours and minutes), `1:30:00`, `2 hours 5 mins`, a leading minus. Days and weeks are refused, and so is `1,500` (a thousand or a fraction, as the import refuses for numbers). Inputs round to whole seconds; the import keeps the exact value, so a stored fraction written back by fill down, paste or CSV does not change. A plain number is **minutes** in the web client's inputs (Jira's default unit; the time log prompt already read it so) and **seconds** on machine paths (CSV and grid paste through the import, the CLI, the API), which keeps the export round trip and existing scripts unchanged.
- **One implementation**: `packages/shared/src/duration.ts` (`formatDuration`, `parseDuration`), used by the web client (`lib/duration.js`: every displayed value through `formatValue`; the field editor, bulk shift, filter conditions, Filters panel ranges, automation values, field defaults, template item values), the server's import converter and the CLI, replacing three ad hoc parsers. The CSV export still writes seconds.

## Consequences

- The admin panel can do everything without a migration or code change.
- Every metadata change bumps the schema version, writes a schema event, and makes clients reload.
- Retired data still uses disk until a purge tool exists.
