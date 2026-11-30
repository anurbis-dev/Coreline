# ADR-0039: Review capabilities per role

- Status: accepted
- Date: 2026-11-27

## Context

ADR-0037 left one question open for R2: who may change a note's state. Until now, anyone who may write a review (edit on the record and on its file field) may do everything in it: write notes, replies and drawings, change a note's state, and set the file's review state (approve, retake).

The owner answered: "в системе должны быть роли для пользователей. А у каждого поля есть настройки для этих ролей: кто видит, кто может менять". Review rights therefore go through Coreline's roles (ADR-0009), set per field like the other field permissions.

A studio needs at least these cases:

- An artist reads the notes on their own Versions but does not approve them.
- A supervisor approves.
- A client sees a picture but not the internal notes.

Constraints:

- Rule 3: enforced on the server, on every path (REST, realtime, CLI).
- ADR-0009: roles are union-only, with no deny rules.
- Nothing changes for existing roles.

## Options considered

1. **New ops on the rule (`review_write`, `review_state`, …).** Every role editor and report learns new ops that only make sense for file fields. "Edit" would no longer imply writing a review, so existing roles would change meaning, or need a migration.
2. **A `review` list on a rule**, naming the capabilities the rule grants on the file and image fields it covers. If the list is left out, the rule grants what its ops already imply today. Existing rules keep their meaning, and union-only still holds: a capability is granted when some rule grants it.

## Decision

Option 2.

### Capabilities

| Capability | Lets the user | Comes from a rule with |
|---|---|---|
| `view` | see the review (rows, shots, realtime, export) | `view`, and the field in its view list |
| `write` | add, change and delete notes, replies, drawings and reference images; import / merge | `edit`, and the field in its edit list |
| `noteState` | change a note's state (`data.status`, and the state events in its thread) | `edit`, and the field in its edit list |
| `reviewState` | set the file's review state (the `status` row) | `edit`, and the field in its edit list |

### Rule shape

- A rule may carry `review: [...]`, a subset of the four capabilities. It applies to every `file` or `image` field the rule covers.
- If `review` is left out, the rule grants every capability its ops imply. Such rules also combine across rules exactly as record rights do (the review is readable where the field is visible on a visible record, and writable where the record matches some edit rule and some edit or create rule lists the field). This is today's behaviour, so existing roles keep their meaning.
- A rule with a `review` list grants its capabilities only under its own row condition and its own field list.
- An empty list grants no review capability. Example: a client role sees the file, but not its review.
- A capability is granted only where the rule's ops imply it. `review: ["write"]` on a view-only rule grants nothing more. Capabilities never widen record or field access.

### Per record

- A capability holds on a record when some rule that grants it matches the record. A rule matches through its row condition, its project scope and its field list.
- The check is the same as for `view` and `edit` today, with one condition per capability: `Access.reviewRows(type, field, capability)`. It returns a filter, `null` for every row, or `"deny"`.

### Enforcement

- **Reading** (GET, export, `review_sub` and every realtime delta) needs `view` on the record. That is in addition to seeing the record and the field, as before. Without it the review answers 404, like anything else the user cannot see. Realtime re-checks it the way it re-checks record visibility.
- **Writing** routes (`PUT …/rows/:rowId`, `POST …/rows`, `DELETE`, `merge`, `import`, `PUT …/shots`) need at least one write-side capability, otherwise they answer 403.
- **The merge classifies every row it would change** by comparing the stored copy with the merged one:

  | Change | Needs |
  |---|---|
  | a `status` row that stays one, or a new one | `reviewState` |
  | a row turned into a `status` row, or a `status` row turned into anything else | `reviewState` and `write` |
  | a note's `status` / `status_at`, or a reply with `event` (a state event) added or changed, on its state keys only (`id`, `event`, `author`, `created`, `edited`, `deleted`) | `noteState` |
  | anything else: a new or deleted row, a drawing, a note's text, captions or pictures, a plain reply | `write` |

  - A row can need two capabilities, for example a note whose text and state both change.
  - If the write needs a capability the user lacks, the whole write is refused with 403. The answer names the capability, the rows are not stored, and no event is written. Partial writes would leave the client's queue and the server disagreeing about what landed.
  - The web queue drops a 403 for good and shows its badge, which is the right outcome for a refused change.
- **Shots** (`PUT …/shots/:shotId`) need `write`.
- **Import** runs the merge first as a dry run (everything checked, nothing stored) and needs `write` for pictures, so a refused import stores no picture and writes no event.
- **CLI** (`coreline review …`) goes through the same routes.

### What clients see

- `GET /api/review/...` adds `caps`: the capabilities the user has on this review, for example `["view", "write"]`.
- The web screen passes `host.can(capability)` to the annotator (Sight R0f): the `caps` of the review's last read, so the annotator hides what the user may not do. A realtime `reload` (permissions or schema changed) re-reads the review and calls `refreshCaps()`. The server stays the authority: a refused change still shows the annotator's "refused" badge.

### Admin

- `review` is part of a rule in `PUT /api/admin/roles/:key` and in `coreline roles`, and is checked like `fields`.
- The role editor shows the four capabilities on rules whose type has file or image fields, and on rules for every type.
- The access report (`describeAccess`) does not list them yet. A per-field report can come with the admin's "why can X see this?" view when it is needed.

## Consequences

- No existing role changes meaning, because a left-out list means today's behaviour.
- A role can now say "may approve" apart from "may write notes", per type and per file field through the rule's field list. It can also say it per project, through project roles.
- Every write route runs one more comparison per changed row, which is cheap next to the merge.
- Author-only edits ("only the author or a lead may change a note") are not covered. Rows carry author names, not user ids (ADR-0037). If studios need it, it waits for the `note` mirror (plan R5), which will carry user ids.
