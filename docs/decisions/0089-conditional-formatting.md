# ADR-0089: Conditional formatting of grid rows and cells

- Status: accepted
- Date: 2026-12-23

## Context

ShotGrid colours rows by rule; Airtable colours a row or a cell when it matches a set of conditions, Google Sheets
applies ordered "if this, then this format" rules to ranges and stops at the first rule that matches, and Linear
leans on status colours. Coreline already had column formats (a fixed background and text colour per column) and status
pills, but nothing that follows the data (gap audit 2026-12-22, row 15). The rule language must be the one filter
language (rule 4): a rule that the filter builder writes, that the server validates, and that the shared evaluator runs.
Rules must follow realtime deltas (rule 5), must not cost scroll time on 100,000 rows, and must stay readable in light
and dark themes.

## Options considered

1. Evaluate rules on the server and send a "format" column with the rows. It works the same for every client, but every
   delta would need the server to evaluate formatting per subscriber, and the rules are personal page layout, not data.
2. Evaluate on the client with the shared evaluator, on the rows being drawn only. No server work, rules apply instantly
   while they are edited, and the cost is bounded by the viewport, not the view's size.
3. Free colours (hex) per rule, as column formats have. Flexible, but a hex picked in the dark theme is unreadable in the
   light one, and contrast is not checked.

## Decision

Option 2, with named theme colours.

- **Shape.** The page config (ADR-0034) gets `highlights`: an ordered list of at most 20 rules
  `{ filter, color, target, bold? }`. `filter` is a filter in the shared language (the advanced filter builder edits
  it), `color` one of `red`, `orange`, `yellow`, `green`, `teal`, `blue`, `purple`, `gray`, `target` `"row"` or a column
  key, `bold` sets the text in bold. Saved views carry it in `layout.highlights` (a `LAYOUT_KEYS` entry), so a
  shared view brings its formatting.
- **Order.** As in a spreadsheet, rules are evaluated in order and the first match wins, separately for the row and for
  each cell. A cell rule and a row rule both apply (the cell's colour shows over the row's). A matching cell rule wins
  over the column's fixed format colours.
- **Evaluation.** `lib/highlights.js` converts the web schema to the shared shape and compiles each rule with
  `validateFilter` (with "me", the time zone and the current time), then evaluates with `evaluateFilter` for each row
  as it is drawn. Links are not followed on the client: conditions are on the record's own fields, which is what the
  advanced builder offers. A rule that no longer validates (field removed or hidden), or whose condition goes through a
  link (a view written through the API may hold one), is skipped and flagged in the editor, never dropped silently or
  evaluated as if the linked value were empty. A rule with "my projects" waits for the reader's project list
  (`GET /api/me/projects`, loaded once by the page) and colours nothing until then: without the list, "not in my
  projects" would match every row. Rules are compiled again when the rules or the schema change, and at least once a
  minute, so relative dates move on; the page redraws once a minute while there are rules.
- **Realtime.** Nothing extra: a delta redraws its row, which reads the rules again.
- **Colours.** `--ct-hl-<name>` tokens with a dark and a light value, mixed into the row's own background
  (`color-mix`, 14 % for rows, 16 % for cells in dark, 22 % in light), so the secondary text keeps at least 4.5:1 on every
  hue over the row, hover and selected backgrounds; a full-strength 3 px stripe on the row number (or the list row and
  card edge) says the same without relying on the tint. Selection stays the strongest signal. The table, list, cards
  and board views draw row rules; only the table draws cell rules.
- **Server.** The server stores layouts as given but checks them (rule 3): each rule's filter must validate for the
  author, its colour must be one of the names, and its cell column must be one the author can see. A reader of a shared
  view does not get rules whose filter or cell column names a field hidden from them.
- **Editor.** "Conditional formatting…" in the page's view menu: rules in order with their condition in words, the
  target (whole row or a shown column's cells), eight colour swatches, bold, move up / down, remove, and Add rule (which
  opens the filter builder first; cancelling adds nothing). Changes apply and are saved at once, as the column format
  dialog does.

## Consequences

- No new server capability and no CLI command: `coreline views` already stores and reads layouts.
- The per-row cost is about 1.2 µs with 20 rules (measured in headless Chromium on 100,000 tasks); a frame draws about
  45 rows, so rules add well under 0.1 ms of script per frame, within run-to-run noise of the draw itself
  (`docs/benchmarks/2026-12-23-conditional-formatting.md`).
- Conditions through links ("the shot's status is final") are not available in rules; they would need the linked
  records in the client. A later change can add them with the view's linked columns.
- A person's own theme (theme studio) can lower the contrast; the tokens are checked against the built-in themes.
