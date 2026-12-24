# ADR-0094: Tree sections in the Filters panel

- Status: accepted
- Date: 2026-12-24

## Context

Gap audit row #16 (`docs/plans/shotgrid-parity.md`): ShotGrid has a hierarchy browser beside the grid (Project >
Episode > Sequence > Shot, or Asset type > Asset) that narrows the page to the records under a node. Coreline had
facets by link in the Filters panel (ADR-0048) but no hierarchy. The owner's decisions: the Filters panel is on the
right and shows no chips; build for administrators now, roles later; UI questions follow Jira / Asana / Linear practice.

Rules that apply: schema is data (no hardcoded Episode / Sequence / Shot), one filter language, permissions in the
query layer, realtime deltas, the counts budget of ADR-0048, mobile, honest UI states.

## Options considered

1. **A separate left-hand tree, as in ShotGrid.** A second panel with its own selection state, its own filter
   semantics and its own place on a phone. It duplicates what the Filters panel already does (narrow, count, stay
   live, save in views), and Linear, Jira and Asana do not keep a separate tree beside lists either: hierarchy is a
   grouping or a filter. Rejected.
2. **A tree as a new filter operator** ("under node X"). Every client, the agent and the SQL compiler would learn it,
   and it would only restate what link paths already express. Rejected.
3. **A tree as a kind of Filters panel section, compiled to plain conditions.** A node is "the value at this level is
   X", which the filter language already has through link paths (`entity:shot.sequence is X`). Ticks combine with the
   other sections and saved views exactly like a value section's. Chosen.

## Decision

### What a tree is (schema is data)

A tree is named by a key: the leaf link path, then each parent field going up, joined by `>`.

- `entity:shot>sequence>episode` on tasks: Episode > Sequence > Shot, tasks on shots only.
- `entity:asset>asset_type` on tasks: Asset type > Asset.
- `sequence>episode` on shots: Episode > Sequence.

Each level's path is the level below plus one field (`entity:shot`, `entity:shot.sequence`,
`entity:shot.sequence.episode`), so a tree is well-formed by construction. A tree has 2 to 4 levels. The leaf is a
link; when it names a type (`entity:shot`), the leaf level groups by the link itself and every node carries the scope
`entity type_is shot`. Every level below the top is a link (single target, or the path cannot go through it); the top
may be any single value that can be grouped (link, status, choice, checkbox). Lists and date-times cannot be levels.

Nothing names a business type: trees come from link fields. The parsing, node conditions and tick compilation live
in `packages/shared/src/filter/tree.ts`, used by the server, the CLI and the web client.

A tree is a section like any other: `{ "field": "<tree key>" }` in the studio's `ui.filterSections` (administrators,
ADR-0048), in a person's page config and in saved views. The starter schema gives tasks and versions
Episode > Sequence > Shot (and tasks Asset type > Asset), and shots Episode > Sequence, in place of the flat sequence
section. People add trees from "Add filter section ▸ Add a tree": a link of the page's type (one entry per target of
a polymorphic link), then a parent field, and optionally the parent's parent.

### Ticks map to the filter language

A tick is `{ level, value }` under the tree key in the grid state's `facets` (so it is in the address and in saved
views). A tree's ticks compile to one condition (`treeCondition`):

- a node with a value is `field_at_level is value` (a link names one record, so no condition from the levels above
  is needed); several nodes of one level become one `in`;
- "(no value)" at a level is `field is_null`, ANDed with the tree's scope (a task on an asset also has no sequence);
- nodes are ORed, like the values of one section; sections are ANDed as before.

Shared filter cases cover the two shapes this produces (scope AND `is_null` through a path; an `or` of a path `is` and
a link `in`), so the SQL compiler and the JavaScript evaluator are tested on them (rule 4). Ticking a parent and a
child is allowed: the child adds nothing, and is drawn as "already in".

### Counts, lazy loading and the budget

A node's count is the number of records under it with the other sections applied and the tree's own ticks left out
(ADR-0048's rule). Two optional fields on a batch `/api/group-counts` section carry this, with no new endpoint:

- `within`: a condition this section alone counts under;
- `group`: sections of one group are pieces of one panel section, so their selections are not applied to each other.

The panel sends the tree's top level (field = top level, `within` = scope, `selection` = the tree's ticks) and one
piece per **open** node (field = next level, `within` = the node's condition), all in one group. Children are counted
when a node is opened (lazy, as Linear's and Jira's hierarchy pickers load), at most 19 open nodes per tree; a tree's
pieces always travel in one request. Each piece is an ordinary section of the engine: the counts cache keys it by its
own effective filter (`within` included), so opening a node re-counts only that node, and the top level and the other
open nodes come from the cache. A piece whose `within` follows a path costs a join per hop under the reader's row
condition, as path sections already do; there is no new budget line, and the existing panel budget is unchanged for
pages without a tree.

Nodes per level: 200 counted, 50 shown before "Show more"; more than 200 says so.

### Permissions

Nothing new to enforce: every piece is a section of the engine, so hops are joined under the reader's row
conditions and a hidden record counts as "(no value)", hidden records are never counted, and a level on a field the
reader cannot see makes the section invalid. `ui-settings` drops studio trees the reader cannot count
(`panelSectionProblem`); saved views refuse, and hide from readers, a tree whose levels they cannot see. Roles that
should see different default trees come later (owner: admin first).

### Realtime

The panel's live subscription (ADR-0048 `aggregates_stale`) watches every level's path of each tree, so a change to
a shot's sequence or a sequence's episode re-counts the open sections.

### Keyboard and touch

The tree follows the WAI-ARIA tree pattern on a flat list (`role="tree"`, items with `aria-level`, `aria-setsize`,
`aria-posinset`, `aria-expanded`, `aria-checked`), with a roving tab stop: Up / Down, Home / End, Right opens or goes
to the first child, Left closes or goes to the parent, Space or Enter ticks (with Ctrl held, collected like clicks).
A click on a row ticks; the arrow opens. On touch screens rows are 44 px and the arrow is a 40 px target. A node
ticked while its parent is closed (from a saved view or a link) is listed above the tree, so no tick filters out of
sight. "Loading…" under an opened node appears only after 300 ms.

### CLI (ADR-0012)

`coreline tree TYPE KEY [--depth N] [--filter JSON] [--tz ZONE]` prints a tree with counts, reading it as the panel
does; `coreline group TYPE --section JSON` accepts `within` and `group`.

## Consequences

- Trees save, share and combine with everything that takes a filter (saved views, links, CSV export, the board, the
  agent), because they are plain conditions.
- No separate hierarchy panel to keep in step; a phone gets the tree inside the same Filters popover.
- The tree key is a compact string; a typo in a studio setting is refused by the settings shape check, and a tree
  that does not resolve for a reader is left out, like any section.
- A tree whose top level has thousands of nodes is cut at 200 and says so; a search inside trees can come later if
  studios need it.
