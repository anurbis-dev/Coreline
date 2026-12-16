# ADR-0068: Field history and the journal as the reader may see it

- Status: accepted
- Date: 2026-12-16

## Context

"Who changed this, and when?" is a daily question. The journal answers it, but its audit view (`GET /api/journal`, Admin, Journal) is for administrators only: it shows every event, settings and schema changes included, with no permission filter. The record page shows a record's recent activity, mixed with notes, not the history of one field.

Rule 3 applies: a field the reader may not see must never appear, not even as the fact that it changed.

## Options considered

1. **Open `/api/journal` to everyone with a permission filter.** It reads raw events, including system events (`_settings`, `_role`, ...) that have no record to check against. Every system type would need its own rule.
2. **Extend the activity feed (ADR-0021).** It already shows only the records the reader may see now, strips changes to visible fields, and leaves out updates that touched only hidden fields. It lacks filters. Chosen.

## Decision

`GET /api/activity` takes five more filters:
- `actor`: a user id;
- `op`: create, update, delete or restore (record events only);
- `from` and `to`: ISO times, `to` exclusive;
- `field`: a field of `type`.

A field must be one the reader may see; otherwise the answer is 400, as for an unknown field. With `field`, only the events whose changes name that field are returned, each with that field's change only. The filters apply in SQL (`e.changes ? field` for the field), so paging with `before` works as before.

The record page shows a small history button on each field's label (on hover, always on touch). It opens the field's changes: who, when, before → after, and "set to X when made" for the creation, newest first, with "Show older".

`/history`, in the account menu, is the journal for everyone:
- filters by project (the reader's projects), type, field (once a type is chosen), kind, days (both included) and "only my changes";
- the filter is kept in the address;
- it uses the same rows as the admin journal (`changeRows`), without the admin-only parts (system events, undo, transactions).

Administrators keep the full audit view.

CLI: `coreline activity ... [--actor USER_ID] [--op ...] [--from D] [--to D] [--field F]`. A date alone is its start in UTC; a date-time needs an offset.

## Consequences

- No new table or index. A field filter over a whole project scans the journal backwards in batches of 200 (at most 10 per page) and continues from `nextBefore`, so a rare field may need several pages.
- The feed checks visibility against the records as they are now. A record the reader could see before but not now has no history for them, the same as the activity feed today.
