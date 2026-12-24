# ADR-0092: "Create another" and a record per pasted line in the create dialog

- Status: accepted
- Date: 2026-12-24

## Context

Gap audit 2026-12-22 row 9 (`docs/plans/shotgrid-parity.md`): ShotGrid users enter records fast through a blank row at
the top of the grid, typing and tabbing on. Coreline creates one record per dialog (`entity/create-record.js`,
ADR-0069); many records go through the import page. The audit chose to rethink, not copy: no blank editable row in a
windowed grid (ADR-0026), whose rows are records and whose keys already mean spreadsheet moves (ADR-0083). Constraints:
every create goes through `/api/batch` (`applyBatch`, permissions, journal, realtime, task templates on create), each
create stays undoable, the dialog's layout per role is unchanged, phones keep working (rule 8).

## Options considered

1. **A blank row in the grid.** Familiar to ShotGrid users, but a row that is not a record breaks sorting, grouping,
   filters, the windowing and the keyboard model, and has no room for required links or the form layout. Rejected.
2. **Close and reopen the dialog.** What exists: one click and the context (the linked shot, the status) lost per
   record.
3. **Keep the dialog open after a create** (Jira "Create another", Linear "Create more", Asana): the form starts the
   next record with the context kept, focus back in the first field, a list of what was made. Chosen.
4. **For paste-to-create**: a paste of several rows into the grid past its last row (ADR-0083 says a paste never adds
   rows), or a list pasted into the dialog's name field, a record per line (Asana, Linear sub-issues). The grid path
   needs new rows mid-paste and mixes "update" with "create"; the import page now takes pasted cells for full tables
   (ADR-0063 amendment "pasted cells"). The name-field paste is cheap and reuses the form's other values. Chosen.

## Decision

- **"Create another"**: a checkbox in the dialog's footer, remembered per person in this browser
  (`coreline-create-more`, ADR-0034). With it on, Create (or **Ctrl+Enter / ⌘+Enter from any field**, which first keeps
  the value being typed; not while a menu or picker is open, whose choice lands only when it closes) writes the record
  and the dialog stays:
  - the fields filled in advance (the record a linked tab belongs to) and the **chosen** values (status, choices,
    links, tags, checkboxes) keep what they hold (a value the person cleared stays cleared); the **typed** values (name, numbers, dates, text) are cleared (`keptValues` in
    `lib/create-form.js`). Jira keeps more, Linear clears title and description only; "chosen stays, typed goes" is
    one rule a person can predict;
  - focus returns to the first field; Escape and Cancel close at once unless something was given since the last
    create;
  - under the form, "N Shots created in this dialog" (announced politely) lists the records, latest first (20 shown),
    each with its own **Undo**; an undone one stays listed, struck through;
  - closing the dialog shows one toast "N Shots created." whose Undo takes back the ones still there (with "Create
    another" off, the create closes the dialog and this is the usual toast); the dialog does not close while a create
    or an undo is on its way, so no record is left without an Undo.
- **A list pasted into the name**: when the type's display field is a one-line text field, pasting text with two or
  more non-blank lines into it offers "Create N Shots, one per line, each with the other values of this form?" with a
  sample, or "Paste as one line". A range of several spreadsheet columns names the records by its first column and
  says that the import page takes whole tables. Creating sends **one `/api/batch`** of N creates (one transaction, task templates
  apply to each), at most 500 (`MAX_PASTED`; more says to use Import). "Creating N Shots…" shows until the answer.
  Afterwards the same as one create: with "Create another" on they join the list, otherwise the dialog closes with a
  toast whose Undo takes back all N.
- **Undo of a create** moves the records to the Trash through `POST /api/bulk/delete` (one journaled transaction, no
  versions). A `/batch` delete needs each record's version, which server-side writes (a time log's cost, ADR-0088)
  change a moment after the create; the earlier versionless `/batch` delete was refused since `/batch` began to
  require versions, so the toast's Undo had stopped working. Fixed here for every create from the dialog.
- No server change, no migration, no CLI change (`coreline records create` and `coreline import` already cover it).

## Consequences

- Entering 20 shots of a sequence is: open, choose the sequence and status once, then type a code and Ctrl+Enter per
  shot, or paste the 20 codes once.
- Each create is its own transaction; the list in the dialog is the way to take one back.
- The kept values are a fixed rule, not a per-field setting. If studios ask for "keep this field too", a pin per field
  in the dialog is the next step.
- A pasted list fills only the name; a table with more columns belongs on the import page, which says what each row
  would do before it writes.
