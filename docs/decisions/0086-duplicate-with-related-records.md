# ADR-0086: Duplicate with related records ("Duplicate with tasks")

- Status: accepted
- Date: 2026-12-23

## Context

Duplicate (stage p27, `data/duplicate.ts`) copies the selected records of one type and leaves the records linked under
them alone; "Apply task template" makes new tasks for the copies. Studios also duplicate a shot together with the tasks
made for it by hand, as ShotGrid's "Duplicate with tasks" does. Coreline's schema is data (rule 1), so "the tasks of a
shot" cannot be a hardcoded pair of types: it is any type whose single link field points at the duplicated type. Task
dependencies (`multi_entity`) and their terms (`link_terms`, ADR-0075, keyed by record id) between the copied tasks must
point at the copies, not at the originals.

## Options considered

1. Copy through the task model only (task type + its `link` field). Simple, but names one relation; a studio whose
   children are "plates" or "bids" could not use it, and the CLI would need a second mechanism later.
2. Any related type, chosen per request as a pair `{ type, link }` where `link` is a single `entity` field of `type`
   that may point at the duplicated type. Generic; the dialog lists the pairs the reader may use with their counts.
3. Recursive copy of a whole subtree (shot → tasks → versions). Versions and notes are history and are not copied in
   any tool compared (ShotGrid, ftrack, Airtable); a subtree makes limits and permissions much harder to explain.

## Decision

Option 2, one level deep.

- `POST /api/bulk/duplicate` takes `with: [{ type, link }]` (up to 10), `keepLinks` (default true) and
  `reset: ["status" | "dates" | "people"]`. `POST /api/bulk/duplicate/related` `{ type, ids }` lists the pairs the reader
  may copy with how many records each holds under the selection (what they see; selected records they cannot see are
  refused as for Duplicate), for the dialog; the task model's link is marked `suggested`.
- A pair qualifies when the reader sees the type, may create its records, and may see and edit `link`, a single
  `entity` field (a multi link is not a hierarchy: one task under two shots would be copied twice or not at all).
  Projects never qualify. The related records are read as the reader sees them (row conditions, hidden fields absent,
  Trash excluded), so hidden records are not copied and hidden fields are not copied, as for the selection itself.
- Each related copy takes the same fields a plain copy takes (`copiedFields`), its `link` re-pointed to its parent's
  copy, its project from the original, its name unchanged (a unique display field takes the first free " (copy N)").
- `keepLinks`: links from a related copy to another original that is copied in the same request (dependencies between
  tasks, link terms keyed by those records' ids) are re-pointed to the copies; with `keepLinks: false` they are dropped.
  Links to records not copied stay as they are. The selected records' own links are never re-pointed (as plain
  Duplicate). The write path resolves batch refs inside `link_terms` entries (`{ ref, kind, lag }`), so the copies are
  linked in their create events, with no follow-up updates.
- The related copies are ordered so every link to another copy points at an earlier operation; links among related
  copies that form a loop are refused up front (`details.loop`) with the advice to duplicate without keeping links.
- `reset` leaves these fields out of every copy so they take their defaults: `status` fields; `date`, `datetime` and
  `date_ranges` fields; links to people (fields whose targets include a type that users are linked to as their person).
  A required field without a default keeps its value.
- "Apply on create" task templates run for each selected record's copy unless tasks are copied under it through the
  task model's link (the tasks are copied instead of made twice); a copy with no task to copy gets the template's.
- Everything is one `applyBatch`: one transaction, one journal transaction (one Undo), permissions checked per
  operation and field by the write path, realtime as any create.
- Limits: the selection stays at 1,000 (`MAX_DUPLICATE`); copies in all at 5,000 (`MAX_DUPLICATE_TOTAL`), counted
  before anything is read in full, refused with `details.total`.

## Consequences

- The dialog is generic: it shows whatever pairs the schema and the reader's rights give ("Tasks · Link (12)").
- One loop through links among siblings refuses the copy with links kept; the person can copy without links.
- Measured in `duplicate.test.ts`: one shot with 500 tasks (dependencies and terms re-pointed) in one request; the
  number is in docs/STATUS.md. 5,000 copies stay under the catch-up budget (10,000 events in 2 s) as one journal burst.
