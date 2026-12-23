# ADR-0080: List field indexes without a GIN pending list

- Status: accepted
- Date: 2026-12-23

## Context

A promoted list field (multi link, tags, multi choice; ADR-0001) gets a GIN index (`jsonb_path_ops`). The schedule walk (ADR-0059, ADR-0071, ADR-0075) reads the dependency list's index right after a save writes thousands of row versions: "which tasks wait for these 100 ids" (`@>`), level by level.

GIN's default `fastupdate = on` puts new entries in a pending list that is merged into the index only by (auto)vacuum, by `gin_clean_pending_list`, or by the writer that pushes the list past `gin_pending_list_limit` (4 MB). Until then every index scan reads the whole pending list. A task update is not HOT (dates are indexed), so every row a save writes adds pending entries to every list index of the table, even when the list did not change.

Measured in `docs/benchmarks/2026-12-22-gantt-summaries.md`: 33 saves in a row of a 500-task group with its 1,500 waiting tasks took 2.1–2.5 s p50 (budget 2 s) and up to 16 s p95 on the main branch of the time; the same save on a merged index took 0.3 s.

## Options considered

1. **Leave it to autovacuum.** Fine for drags minutes apart; a planner moving big groups back to back waits seconds per save. Rejected.
2. **Merge after each save** (`gin_clean_pending_list` in the schedule route). Moves the cost into the save that wrote the entries, but only for that route; a big import or bulk edit followed by a walk still pays, and the function needs the table owner.
3. **A smaller `gin_pending_list_limit`** on the index. Bounds the scan, but the writer that crosses the limit pays the whole merge in its request (a random slow save), and reads still scan up to the limit.
4. **`fastupdate = off` on the dependency field's index only.** The dependency field is a setting (`tasks.model.dependencies`) that can point at another field; the index option would have to follow the setting, and other list reads (assignee filters, "waits for X") keep the problem.
5. **`fastupdate = off` on every list field's GIN index** (chosen). Each write inserts its few entries into the index at once (a list of links hashes to one key per element); reads never scan a pending list.

## Decision

- `indexDdl` creates list field indexes `WITH (fastupdate = off)`; field promotion (ADR-0001) and new fields use it.
- Migration 0034 sets `fastupdate = off` on every existing GIN `jsonb_path_ops` index of an entity table (`entity_types.table_name`) and merges what is pending with `gin_clean_pending_list` (turning the option off does not merge by itself). `ALTER INDEX ... SET` takes a SHARE UPDATE EXCLUSIVE lock (reads and writes continue) and rewrites nothing; the merge costs at most one pending list (4 MB) per index. Back up first, as for every migration (`deploy/install.sh` does).
- Trigram indexes of text fields (`gin_trgm_ops`) keep `fastupdate = on`: a name holds many trigrams, so immediate inserts cost writes more, and nothing reads them right after a bulk write.

## Consequences

- Measured in `docs/benchmarks/2026-12-23-list-index-fastupdate.md` (100,000 tasks, main interleaved on the same machine): 33 back-to-back saves of 500 tasks with 1,500 waiting tasks 431–491 ms p50 (main 2.5 s), within the 2 s budget; the 200-dependent cascades 60–72 ms p50 (main 98–128 ms), because earlier cases' pending entries no longer slow them. Single edits are unchanged within noise (name 3.5–4.3 ms, dependency list 5.4–5.9 ms p50; main 4.0, 4.8–5.7); a 100-task batch 13.3–13.6 ms (main 12.7–12.8).
- A save that writes 2,000 rows pays their list index inserts at once: the 500-group save on a merged index is 325–345 ms p50 against 296–306 on main (about 10%, budget 1,000 ms).
- New list indexes, and indexes a future migration builds, must keep the option; `indexDdl` is the one place that builds them.
