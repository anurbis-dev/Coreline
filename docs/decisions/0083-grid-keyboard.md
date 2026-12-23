# ADR-0083: Spreadsheet keys in the grid: active cell, range, copy, paste, fill

- Status: accepted
- Date: 2026-12-23

## Context

Stage p28 of `docs/plans/shotgrid-parity.md`: people who live in Google Sheets, Airtable and ShotGrid expect to move
through the grid with the keyboard, select a block of cells, copy it out as TSV, paste a block from a spreadsheet
into the grid, and fill a value down. Constraints:

- the table is windowed (ADR-0026): only rows near the viewport exist as elements, and realtime deltas redraw them by
  key at any time;
- every write goes through the single write path with the reader's permissions, one journal transaction and Undo
  (ADR-0017), and a paste must report refused cells honestly (docs/ui-states.md);
- text typed or pasted must be read per field type exactly as elsewhere; the import (ADR-0063) already converts text
  to values on the server (numbers, timecodes, dates, choices by label, links by name) and reports every bad cell by
  row and column;
- phones draw cards, not the table (rule 8): the keys are a desktop feature, touch selection must keep working.

## Options considered

1. **Focus model.** (a) Roving tabindex, the focus on the cell element: a windowed redraw replaces the element and
   drops the focus; every draw would have to put it back. (b) **The focus stays on the grid element, the active cell
   is named by `aria-activedescendant`** (WAI-ARIA grid pattern): redraws never move the focus; the active cell is
   kept as (record id, column key) and painted after each draw.
2. **Paste write path.** (a) `/api/batch` with versions built in the browser: the browser would have to parse every
   field type and resolve link names itself, a second converter that drifts from the import's; one refused record
   stops the batch. (b) `/api/bulk/update`: one value for all records, not a block. (c) **`/api/import` matched by
   record id**: the server's converters, every bad cell named, one `applyBatch` (permissions, journal, realtime) in
   one transaction, one Undo. Needs two small additions.
3. **Clipboard content.** (a) Display text only: a date shown as "23 Dec 2026" or a link to one of two shots both
   named "sh010" does not read back. (b) **TSV of the display text for other apps, plus an HTML table carrying the
   exact values** (`data-coreline-cells`), as Google Sheets does with its own HTML; a paste back into the same field
   uses the exact value; so does a field of a type whose text means the same in every field (numbers, dates, text,
   checkbox, tags; not choice keys, not links). Tags travel as a JSON list, which the import also reads, so a tag
   holding a comma stays whole.

## Decision

1b, 2c, 3b. The keys follow Google Sheets, with Airtable's habits where they differ:

| Key | Does |
|---|---|
| Arrows | move one cell; Ctrl/Cmd + arrow to the edge; group rows are stepped over |
| Shift + arrows, Shift + click, mouse drag | extend the range from its anchor |
| Tab / Shift + Tab | next / previous cell, wrapping to the next row; past the last cell the focus leaves the grid |
| Home / End, Ctrl + Home / End | start / end of the row, first / last cell |
| PageUp / PageDown | one screen of rows |
| Enter, F2, typing | edit (typing starts a text editor with the typed text); in the editor Enter commits and moves down, Shift + Enter up, Tab right, Escape cancels; Shift + Enter outside an editor moves up |
| Space | toggles a checkbox, opens choices; Shift + Space selects the range's rows (the batch bar and row menu act on them) |
| Escape | collapses the range, then (as before) clears the row selection |
| Ctrl/Cmd + A | the whole grid as the range |
| Ctrl/Cmd + C | copy the range: TSV of what is shown, plus the exact values |
| Ctrl/Cmd + V | paste: one cell fills the range; a block whose size divides the range repeats over it; otherwise it lands once from the range's corner, and what falls past the last row or column is cut off and said; sizes count records (group rows take no clipboard row) |
| Ctrl/Cmd + D | fill down: the range's top row into the rows under it; on one row, the row above into it |
| Delete / Backspace | clear the range |
| Fill handle (mouse) | dragging the range's corner down repeats its rows over the rows passed (copies, no series: Airtable) |

**Writes.** Paste, fill and clear send one `POST /api/import` with `match: "id"` (a column of record ids: each row
updates that record, never creates one, among the records of the type the reader may see, in the page's project) and
`blanks: "clear"` (an empty cell clears the value; the import page keeps the default `skip`). Columns that cannot be
written (built-in, through links, drawn by the page, not editable for the reader's role) are left out and the notice
says how many. All or nothing: when any cell is refused (a value that is not of the type, a link name that matches
none or several records, a record gone or out of reach, a row-level permission refusal) nothing is written, the
refused cells are outlined in red for a few seconds and the notice names the first one. A success offers Undo of the
whole transaction. A write over 300 ms shows "Pasting N cells…"; at most 5,000 rows at once (the import's limit). The
CLI gets the same: `coreline import TYPE FILE --match id --blanks clear` (ADR-0012).

**Copy** uses the browser's `copy` event (no clipboard permission); when the range covers rows not loaded yet, they
are fetched by id first and written with `navigator.clipboard.write` ("Copying…" meanwhile).

**Accessibility.** The grid has `role="grid"`, `aria-multiselectable`, `aria-rowcount` and `aria-colcount` for the
windowed rows, `aria-colindex` per cell, `aria-selected` on the range's cells and `aria-activedescendant` on the
active one. Clicking a button inside a cell (checkbox, thumbnail, choice) keeps the keys with the grid.

**Phone.** Cards below 40rem are unchanged (tap opens, long press opens the row menu, row numbers select). In the
table on a touch screen a tap sets the active cell; a finger drag keeps scrolling; the fill handle is hidden for
coarse pointers.

## Consequences

- The grid feels like a spreadsheet without a second copy of the field converters: the import's text rules are the
  paste rules, and a converter fix helps both.
- Undo after a paste is one transaction; a field changed again since is a conflict (ADR-0017).
- A paste reads records fresh on the server and writes with their versions, so a change between read and write in
  the same instant is refused as a conflict and named.
- Cut (Ctrl+X) and series fill (1, 2, 3…) are not in this step; a paste does not add rows past the last one.
- Measured on the dev container (headless Chromium, 100,000 shots, 1440 px): key handler p50 0.1 ms, p95 0.7 ms; two
  frames per move including the windowed redraw (p50 33 ms at 60 Hz); Ctrl+End to row 100,000 0.2 ms in the handler;
  a paste of 500 cells (250 rows × status and cut in) 86–140 ms to the server's answer and about 170 ms until the
  delta shows the new values. Within the ADR-0026 budgets.
