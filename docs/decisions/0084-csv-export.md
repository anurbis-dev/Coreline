# ADR-0084: CSV export of a view or a selection

- Status: accepted
- Date: 2026-12-23

## Context

The ShotGrid gap audit (`docs/plans/shotgrid-parity.md`, 2026-12-22, row 7) lists "Export CSV / Excel" as missing: people take a page's rows to a spreadsheet for bids, client reports and delivery lists. "Copy rows" (stage p27) puts tab-separated text of selected rows on the clipboard, but only rows the browser has loaded or fetches one page at a time, with no row count to speak of.

Constraints: rule 3 (a field or record the reader may not see never appears, in any response), rule 4 (one filter language: the export takes the grid's filter as it is), rule 6 (the budgets; nothing about an export may hurt others' reads), ADR-0012 (a CLI command with the capability), `docs/ui-states.md` (a long operation stays visible, an error says what to do).

The open questions: answer at once with a stream, or as a background job with a download link; how values are written; whether an export is logged; Excel.

## Options considered

### Delivery

1. **A pg-boss job writes the file to storage, the client polls and downloads a link.** Survives a closed tab and a server restart, needs a job table entry, a file in storage with a lifetime and its cleanup, a status endpoint, and a signed link that must not outlive the reader's access. Worth it only if an export takes long enough that people leave.
2. **The route streams the file as it reads it.** No state to clean up; the reader's permissions are checked at the moment of reading; the request lives as long as the download.

Measured (`tools/bench/src/export.ts`, `docs/benchmarks/2026-12-23-csv-export.md`): 100,000 tasks with 10 columns (links by name, a path column, a long text) export in 1.5 s (no sort), 1.7 s (sorted on two fields without an index), 1.2 s for a reader with row conditions on two types (71k rows); first bytes after 9 to 111 ms; 12 MB of CSV; the live heap grows by under 3 MB and the resident size by under 1 MB. Streaming is chosen: an export is shorter than most uploads, and a job would add the whole machinery of option 1 for a wait of two seconds. Revisit if a real export takes over a minute (several million rows), which the 100k-row `queryIds` limit of a grid view keeps far away for the web.

### Reading the rows

1. **Keyset pages through `queryRecords`** (as `/query`). Each page sorts the whole filtered set again: 2.6 s for the sorted 100k case, against 1.7 s for a cursor, and growing with the square of the row count; pages also come from different moments.
2. **One server-side cursor** (`DECLARE ... NO SCROLL CURSOR` in a `REPEATABLE READ READ ONLY` transaction, `FETCH 1000` per step). One sort, one snapshot (every row from the same moment), flat memory. It holds a database connection for the download's length. Chosen; at most two exports stream at once per server process (`MAX_CONCURRENT_EXPORTS`) and one per person (`MAX_EXPORTS_PER_USER`), others get 429 `busy`, so readers and writers always keep connections and one reader cannot take every slot. An export whose client reads nothing for 60 s, or that runs over 15 minutes, is ended (its cursor rolled back, its slot freed): a stalled or vanished client cannot hold a snapshot open.

The statement is the same one `queryRecords` builds (`recordsSql`: the reader's row conditions, link paths under their own conditions, query field values), without limit or cursor. Path columns and the names of linked records are read per batch of 1,000 through the existing permission-checked code (`computeColumns`, `queryRecords`).

### Values

Display values a spreadsheet and our own CSV import (ADR-0063) read back: numbers plain with a point and no grouping (durations in seconds, currency amounts), timecodes `HH:MM:SS:FF`, dates `YYYY-MM-DD`, date-times ISO 8601 UTC, checkboxes `true`/`false`, choices by label, links by the linked record's display value, lists joined with `, `, files by name, day ranges `from/to`. A linked record the reader may not see leaves an empty cell (its name is not theirs to know). The header row holds field labels, `Sequence > Code` for a path. The formatter is `exportText` in `packages/shared/src/csv.ts`, so the agent or another client can write the same file.

Text that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'` (CSV injection, OWASP): a spreadsheet opening the file never runs a formula someone typed into a description. Numbers are not touched, so `-5` stays a number. The cost is that such text comes back with the apostrophe on a re-import; rare, and safer than the alternative.

### Excel

A UTF-8 byte order mark by default (`bom: false` turns it off), CRLF line ends, and a choice of separator (`,`, `;` for spreadsheets set to a European locale, tab). No `.xlsx` writer: it would be a dependency for little gain, and Excel opens the CSV.

### Audit

An export is a read. The journal records changes (rule 2) and feeds activity, notifications and realtime; a read there would be noise in all of them, and logging only CSV while `/query` pages and `coreline query --all` return the same rows would suggest a control that does not exist. So no journal event. Each export writes one structured server log line (`csv export`: user, type, rows, columns, complete or not, view, selection size, milliseconds) for operations and for answering "who took the client list" from the server logs. If a studio needs read auditing, it belongs to every read path at once, as its own decision.

## Decision

- `POST /api/export/csv` with `{ type, filter?, sort?, columns?, ids?, timeZone?, bom?, separator? }`, or `{ view, project?, ... }` for a saved view (its filter, columns and sort, groups first). Streams `text/csv; charset=utf-8` with `Content-Disposition: attachment`. Bad input (unknown or hidden field, bad filter or sort) answers 400 before any byte; a failure mid-file cuts the connection, so a client never takes a partial file as whole. Without `columns`, every field the reader may see.
- A grouped grid comes out flat: its group levels lead the sort where SQL can sort them (not links and lists), so each group's rows stay together.
- Web: "Export CSV" in the grid toolbar (in the view menu on a phone, where the toolbar has no room), "Export N rows to CSV" in the batch bar and the row menu. The export reads the stream, shows "Exporting… N of M rows" with Stop after 300 ms, then the saved file's name or the error with what to do.
- CLI: `coreline export csv TYPE [--filter] [--sort] [--columns] [--ids] | --view ID [--project ID]`, `[--out FILE] [--separator ,|;|tab] [--no-bom] [--tz ZONE]`; to stdout without `--out`.

## Consequences

- A slow client holds one of two export slots and a connection while it reads, at most 60 s without reading and 15 minutes in all; a third export, or a second one of the same person, is refused with 429 and retried by the person. Watch the log line's `ms` once real studios use it.
- The browser keeps the whole file in memory before saving it (12 MB for 100k rows); fine for the grid's 100k-row limit. A file far larger would need the File System Access API or a link, a later decision.
- Rows changed while an export streams come as they were when it started.
