# ADR-0097: Query fields that return the latest linked record

- Status: accepted
- Date: 2026-12-24

## Context

ADR-0096 added `latest_version_code` and `latest_version_status` to shots, assets and tasks: the latest version's name and status as query fields (ADR-0070). A ShotGrid studio also expects a **Latest version** column that is the version itself: its thumbnail in the grid, and a click that opens it. ADR-0096 left the key `latest_version` free for that, since ADR-0070's `latest` returns a value of a child field, never the child record.

Constraints:
- **Rule 1.** The link is a query field defined as data; generic code never names `version`.
- **Rule 3.** The linked record must be one the reader may see, on every path: REST, WebSocket, agent sync, and the thumbnail it shows.
- **Rule 5.** A newer version, or the latest one deleted or moved to Trash, must reach open grids as a delta-driven refresh, not a reload.
- **Rule 6.** No lookup per row beyond ADR-0070's one indexed lookup per row and field; the thumbnail must be read for the page at once (no N+1).

## Options considered

1. **A stored link kept current by automation** (a rule that sets `shot.latest_version` when a version is created). Breaks for readers with a row condition on versions (they would see a link to a version they may not see, rule 3), and needs a second rule for deletes and Trash.
2. **A new operation `latest_record`.** Clear, but a second name for what `latest` already does: pick the first child in an order.
3. **`latest` with no `field`.** The definition `{ "type": "version", "via": "entity", "op": "latest" }` returns the latest child record as a link. Everything that already works for `latest` (filter, sort keys, the reader's row condition, `columns_stale`, the grouped pass) applies unchanged.

## Decision

Option 3.

### Definition

- `op: "latest"` without `field` is now valid (before, `latest` needed one). `count` still takes no field; `sum`, `avg`, `min`, `max` still need one.
- **Derived type:** `entity`, with `targets: [<child type>]` (settings and the field definition alike), so the field shows, filters and picks like any single link.
- Validation, references, retirement guards, journaling and the CLI are those of ADR-0070: `coreline schema add-field shot latest_version --label "Latest version" --query '{"type":"version","via":"entity","op":"latest"}'`.

### Values

- The SQL expression selects the child's `id` (`bigint`) under the same `WHERE … ORDER BY … LIMIT 1` as any `latest`. The API value is a link `{ "type": "<child>", "id": n }`, or null.
- **Permissions (rule 3):** the child is read under the reader's row condition, so the record a reader gets is the latest one *they* may see; a reader who may not see the child type reads null. Its name comes from the names endpoint and its thumbnail from the thumbnail column, both through the reader's access.
- **Filters:** `is`, `in`, `is_null`, `type_is` and their negations compile against the expression (`entityLeaf` reads it as the link id; the type is the one target). JavaScript evaluation on clients is unchanged: the value is a link like a stored one.
- **Group by and summaries (ADR-0048 amendment of ADR-0070):** grouped as a link (id and type), so group headers show the record's name.
- **Not sortable,** like every link.
- **Not a path hop.** A filter, sort, column or formula path cannot continue past a computed link (`latest_version.status`): the shared validator, the formula checker and the web path picker refuse it. A hop through a computed link would need the hop chain in four compilers (filter, sort, aggregate, formula) and the realtime dependency set of the hop; it is a separate step if studios ask. `latest_version_code` and `latest_version_status` (ADR-0096) cover the common columns.
- **Nothing looks records up by a computed link:** it has no stored value. `related` filters and automation triggers or targets, summary and step columns, rollups and thumbnail `latest` sources refuse one as their `via` (400), as `query.via` already did.
- A formula may test `isblank({latest_version})`.

### Thumbnail

- **Column spec `{ thumbnail: true, link: "<field>" }`** (key `@thumbnail:<field>`): the thumbnail of the record a single link of the row points at, from that type's own sources (ADR-0028), for the whole page in one read per target type, through the reader's access. It reuses the `{ link }` thumbnail source's code. It works for stored links too.
- A computed link may also be a type's `{ link }` thumbnail source.
- **Web:** the grid and the record page show a link-valued query field as the linked record's thumbnail beside its name, both opening the record. The grid fetches the thumbnail spec only for shown columns of that kind (each counts toward the view's column limit). The thumbnail is a plain picture link: it never offers an upload into the parent record.

### Realtime (rule 5)

- As for every query field: no values in deltas; a visible change of the child type (a new version, an edit, a delete or a move to Trash) sends `columns_stale`; the thumbnail column depends on the child type and the child type's thumbnail sources. The client re-reads the field and the thumbnail for its visible rows.
- **A fix in the hub that this needs:** the check "a change the reader may see", behind query field notices, read live records only, so a visible latest version moved to Trash sent nothing. It now reads deleted records too (the row condition still applies to them).
- Extra columns (the thumbnail column, like summary and path columns, ADR-0020) keep their rule: any change of a type they depend on marks them stale, since a record that just left the reader's view changes them too.
- **Known limit, as for every query field:** a record that leaves the reader's visibility (a version made private) changes their latest record without a notice, until the next visible change or a reload.
- Agent sync carries no computed values (ADR-0070): unchanged.

### Starter schema

Appended to shot, asset and task in `templates/production-schema.json` (additions only):

| Type | Key | Label | Definition |
|---|---|---|---|
| shot, asset | `latest_version` | Latest version | `{ "type": "version", "via": "entity", "op": "latest" }` |
| task | `latest_version` | Latest version | `{ "type": "version", "via": "task", "op": "latest" }` |

`latest_version_code` keeps its label, "Latest version" (ADR-0096 template edits are additions only); the new link is labelled "Latest version record" to tell them apart in pickers. A studio can rename either in Admin → Schema.

### Existing servers

No migration (nothing is stored). After a backup: `coreline schema import templates/production-schema.json --dry-run`, then without `--dry-run`. The import adds the three fields.

## Consequences

- One more `latest` query field per type: one more indexed lookup per shown row (ADR-0070: +3 ms for three on a page of 100).
- The thumbnail column for a link reads the linked records of the page in one query per target type, and their thumbnails as for the linked type's own thumbnail column.
- Not done: paths through computed links (`latest_version.status` as a column or filter).
