# ADR-0110: Mirrored review notes follow the review's permissions

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0042 mirrors every review note into a `note` record (`review_note_links`, setting `review.noteMirror`). Note records are governed by the note type's role rules only. So a role that cannot see a review (`review: []`, ADR-0039; or a hidden file field; or a record it cannot see) still reads the review's notes through every note path: lists, search, the inbox, notifications, activity, realtime, the agent, CSV. ADR-0042 asked administrators to work around it with `set: { note_type: "internal" }` plus a row condition on such roles. That is easy to forget and breaks AGENTS.md rule 3: a thing the user cannot see must never appear in any response, event or cache.

What has to hold: a reader who may not `view` the review of a record's field (ADR-0039: `Access.reviewRows(type, field, "view")`) gets none of the notes mirrored from that review, on any path, and cannot change them.

Constraints:

- Every read path takes its row condition from `Access.rows(type, op)` and compiles it into SQL (ADR-0009). Fixing it once there fixes every path; fixing it per endpoint would miss one.
- Whether a note is mirrored, and from which review, lives in `review_note_links`, not in the note's fields. The JavaScript evaluator (`evaluateFilter`) cannot read it.
- Role row conditions are never sent to clients or the agent. They evaluate only the reader's own view filters; the server decides membership and sends upserts and removes (ADR-0009, realtime).

## Options considered

1. **A field on the note** (a hidden system field, or the `set` constant) that role conditions read. It can be evaluated anywhere, but it is a second copy of the link, it must be kept right on every mirror path and every setting change, and an administrator still has to write the role condition for each role. Rejected: the gap stays a configuration task.
2. **A check per endpoint** after the query (drop rows whose review the reader cannot see). Counts, group counts, query fields, drill-down, pagination and realtime membership would all be wrong or need their own copy. Rejected.
3. **A server-made row condition node, joined through `review_note_links`**, ANDed into the note type's role condition by `compileAccess`. It compiles to one `NOT EXISTS` over the link table's unique index, so every path that already compiles `rows()` gets it, including counts and paths through links. It cannot be evaluated in JavaScript, so the two server places that evaluate role conditions in memory (realtime membership and the write path's after-check) send those readers' checks to SQL, as they already do for conditions through links.

## Decision

Option 3.

### The node

`ResolvedFilter` gains `{ kind: "reviewSource", visible: [{ type, field, where }] }` (`packages/shared`). It is never parsed from input: `validateFilter` does not produce it, so no saved view, API filter, automation or permission rule can name it. It means "the record mirrors no review note, or it mirrors one from a review the reader may see", where a review on `(type, field)` of record `r` is visible when some entry has that `type` and `field` and `r` matches `where` (null: every record of the type).

SQL (`filter/compile.ts`), for a note at alias `t` of type `T`:

```sql
NOT EXISTS (SELECT 1 FROM review_note_links l JOIN reviews v ON v.id = l.review_id
            WHERE l.note_type = 'T' AND l.note_id = t.id
              AND ((v.record_type = 'version' AND v.field = 'media' AND EXISTS (… version row r WHERE r.id = v.record_id AND <where>))
                   OR …) IS NOT TRUE)
```

`IS NOT TRUE` keeps a NULL from a condition on the reviewed record on the hidden side. A deleted reviewed record keeps its condition: reviews of deleted records are not read anyway, and the note's own rules decide as before.

`evaluateFilter` throws on it ("evaluated in SQL only"), as it does on a related node without a lookup.

### Where it applies

- `compileAccess(…, { mirrorTypes })` builds the node once per user: one entry per `file` or `image` field of every type where `reviewRows(type, field, "view")` is not `"deny"`. When every such field answers `null` (the reader sees every review, as with the starter producer role), there is no node and nothing changes.
- `rows(T, op)` ANDs the node in for every op (view, create, edit, delete) when `T` is a mirror type. Edit and delete matter because a reader must not change a note they cannot see; status changes and replies also still need `noteState` and `write` on the review (ADR-0042).
- **Mirror types** are the note types that hold links (`SELECT DISTINCT note_type FROM review_note_links`, a loose index scan) plus the type `review.noteMirror` names. `PermissionService` reads them when it compiles access (a cache miss). Saving `review.noteMirror` bumps the permissions version, so a new mirror type is picked up before its first link.
- Administrators bypass rules as before. Client accounts (ADR-0098) see notes only through `client_notes` threads; mirrored notes never enter a client's scope, so their access is unchanged.

### Places that evaluate role conditions in memory

- **Realtime** (`hub.ts`): a subscription whose role condition holds the node is a SQL subscription (`viaSql`), and it depends on the reviewed types and the types its entries' conditions go through, so a change there re-checks the view. A link is written in the same transaction as its note, so the note's own event already sees it.
- **Writes** (`write.ts`): `readsOnlyItself` answers false for the node, so the after-check runs in SQL.

### Performance

For a reader without a node: no change. For a reader with one, each note row costs one probe of the unique `(note_type, note_id)` index; only mirrored notes go on to the `reviews` primary key and, for an entry with a condition, one primary-key probe of the reviewed record. Measured on 100k notes, half of them mirrored (see Consequences).

## Consequences

- The workaround in ADR-0042 and docs/API.md (`set: { note_type: "internal" }` plus a row condition) is no longer needed; `set` stays for studios that want to tell mirrored notes apart.
- A role with any restriction on reviews (`review` lists, project-scoped roles, row conditions on reviewed types) now has a filtered view of the note type. The access report shows note `view` as "filtered" for such roles.
- A note created in Coreline is never linked at creation, so `create` is not narrowed in practice; a reply becomes linked in the same transaction and is checked as a reply (ADR-0042).
- New code that evaluates `Access.rows()` in JavaScript must treat `reviewSource` as SQL-only, as it treats link paths and related nodes.
- Measured (`npm run review-note-gate -w @coreline/bench`, local PostgreSQL 16, 100k notes of which 50k mirrored, 2,000 versions in two projects; p50 / p95 in ms):

  | Case | Unrestricted (no condition) | `review: []` | Project role (reviews by condition) |
  |---|---|---|---|
  | page of 100 notes, newest first | 0.9 / 1.4 | 1.5 / 1.8 | 2.3 / 2.9 |
  | page of 100 open notes of one project's versions | 1.5 / 1.8 | 2.0 / 2.3 | 2.8 / 4.0 |
  | count of every note | 6.7 / 7.9 | 24.1 / 32.6 | 28.6 / 29.9 |
  | status group count over every note | 15.4 / 17.1 | 31.5 / 42.1 | 35.5 / 39.1 |

  A page costs about a millisecond more; a count over the whole type pays one index probe per row, about 0.2–0.4 µs, and stays far within the 150 ms read budget. Recorded in docs/ARCHITECTURE.md.
