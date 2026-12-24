# ADR-0093: Formula fields

- Status: accepted
- Date: 2026-12-24

## Context

Gap audit 2026-12-22, row 14 (`docs/plans/shotgrid-parity.md`): ShotGrid has calculated fields, values computed by a formula over a record's own fields. A studio asks for them early: "remaining" (`bid - logged`), "over bid" (`logged > bid`), "frames" (`cut_out - cut_in + 1`), "days until due", a display code built from parts. Coreline has query fields (ADR-0070), which summarize the records that link to a record, and summary columns (ADR-0020). It has no expression over a record's own fields.

What exists and must be reused or kept consistent:

- **The filter language (ADR-0006)** in `packages/shared/src/filter`: a JSON tree validated against the schema, evaluated in JavaScript (`evaluate.ts`), compiled to SQL on the server (`apps/server/src/filter/compile.ts`), with shared cases both must pass (rule 4). Paths up single links (`entity:shot.cut_in`, at most 3 hops), row permissions on every hop, relative dates in the reader's time zone.
- **Query fields (ADR-0070):** computed on read as one SQL expression per field and reader, used in the select list, filters, sorts, groups and summaries, so all of them agree for each reader. Values are not in realtime deltas: clients re-read them after `columns_stale`. Fields of `storage = 'query'`, `FieldDef.computed`, refused on writes.
- **Automation (ADR-0087):** action values are a literal, a dynamic value (`today`, `now`, `me`), a copy from the subject with an optional shift (`{ "copy": "start", "add": 5 }`, evaluated in JavaScript on stored records inside the write transaction), or `null`; plus `compute`, the write path's atomic changes (`add`, `append`, `remove`, ADR-0017). Conditions are filters.
- **Finance fields (ADR-0088):** a field with `settings.finance` is visible only to holders of the finance ability; a query field that reads one counts as one.

Constraints: rule 1 (a formula is field metadata, edited in the admin panel), rule 2 (its definition is journaled; values are not stored, so nothing else is), rule 3 (a value must never tell a reader anything about a field or record they may not see, neither shown nor through a filter, a sort or a group), rule 4 (one language, one evaluator per side, the same cases), rule 5 (deltas, no refetch of rows), rule 6 (budgets). The owner: desktop first, the phone must not break; build for the administrator now.

## Options considered

### Where values live

1. **Stored and recomputed on write.** The write path recomputes a record's formula fields after its own fields change, in the same transaction, and journals the new values.
   - Indexable; reads, filters and sorts as fast as any stored field; deltas carry values for free.
   - A formula over a field of a linked record (`entity:shot.cut_in`) must be recomputed on every record linking to a changed shot: write cascades and derived journal events that nobody made, the cost ADR-0070 rejected for query fields.
   - A formula cannot use a query field (`bid - logged` where `logged` sums time logs), since a query field's value differs per reader. That excludes the most asked-for formula.
   - `today()` cannot be stored.
   - A stored value is one value for everyone: a formula over a field some readers may not see must then be hidden from them as a whole, decided per field, which is coarser than option 2 and still leaks through sorts unless handled.
   - Changing a formula rewrites every row of the type (a background job over millions of rows, with events).
2. **Computed on read, as SQL, like query fields. Chosen.** The formula compiles to one SQL expression per field and reader, used in the select list, WHERE, ORDER BY, group counts and summaries.
   - Permission-aware by construction, free on writes, a formula edit takes effect at once, query fields and `today()` work.
   - Cost on reads: a few arithmetic operations per row on a page, nothing. Filtering or sorting a whole type by a formula reads the operands of every row in scope, like a filter on a non-fast JSONB field: no index (see Performance for the measured budget and the fallback).
3. **Computed in JavaScript after the SQL read.** Simple, but a filter, a sort or a group by a formula cannot run in SQL, so it would need whole-type reads. Refused.

### The language

1. **Extend the filter language's JSON tree with value nodes.** One JSON format, but filters are built by clicking and formulas are typed; a JSON tree is not something an administrator writes by hand, and the filter tree has no arithmetic, no functions and no typing of values.
2. **A small typed text expression language in `packages/shared`, next to the filter language, reusing its pieces. Chosen.** It shares the filter language's field resolution and paths (the same `ResolvedCondition` steps, the same path syntax, row permissions on hops), its value semantics (what is empty, how dates and links compare), and its SQL helpers (`fieldValueExpr`, `linkExpressions`, the `computed` hook). It adds what filters do not have: arithmetic, functions, typed values. Text formulas are what every tool that has them uses (Airtable, Notion, Excel, ShotGrid's calculated fields; Jira automation's smart values are text too).
3. **Embed an existing expression library.** A dependency, and it would give a JavaScript evaluator only; the SQL compiler and the shared cases are the expensive part and would still be ours.

**Filters stay the language of conditions; formulas produce values.** A formula of boolean type is a field, and filters, saved views, role rules, automation conditions and conditional formatting test it like any checkbox (`{ "field": "over_bid", "op": "is", "value": true }`). There is no second condition syntax.

## Decision

### Definition (schema is data)

A formula field is a field with `storage = 'formula'` and the source text in its settings:

```json
{ "key": "remaining", "type": "duration", "storage": "formula", "settings": { "formula": "bid - logged" } }
```

- **Migration 0041** widens `fields_storage_check` to `('json', 'column', 'query', 'formula')`. Additive: no data changes, no table rewrite, nothing to back up beyond the usual pre-migration dump.
- **The source text is stored**, as typed; it is parsed and checked when the schema loads, and the parsed form is cached in `LoadedSchema`. Field references are **keys**, not labels: keys are stable, so renaming a field's label never breaks a formula, and labels may be translated or non-ASCII. The editor shows labels (see Admin UI).
- **The field's type is chosen from the formula's result type**, which is derived and checked on save:

  | Result | Field types the administrator can pick (with their settings) |
  |---|---|
  | number | `number` (decimals), `percent`, `currency` (currency, decimals), `duration` (seconds), `timecode` (fps) |
  | text | `text` |
  | boolean | `checkbox` |
  | date | `date` |
  | datetime | `datetime` |

  So display, formatting, filter operators, sort order, grouping and the pickers work unchanged by field type, as for query fields.
- **Read-only**: `FieldDef.computed` is true; writes are refused (400) in batches, imports, bulk edits and automation targets, as for query fields.
- **Checked on save** against the schema (the parser, the type checker, the limits below). While the formula exists, nothing it names can go away under it; each refusal names the formula field:
  - a field it reads (an operand, a link on a path, a field of a nested formula or query field) cannot be retired or change type;
  - a choice or status key it names as a literal (`status = "fin"`, `has(tags_choice, "hero")`) cannot be removed from the field's choices or its status list;
  - a link target it names (`entity:shot`) cannot be removed from the link's targets.

  Without this, `status = "fin"` would silently become false everywhere after `fin` is replaced by `final`. This is ADR-0070's rule, not ADR-0087's "broken" marking: a broken field would show wrong values in every grid, a broken rule only stops running.
- **Journaled** like every schema change: creating, editing or retiring a formula field writes the `schema` event and moves the versions (ADR-0060) of the owner type and of every type the formula reads. Values write no events and have no history of their own (as query fields).
- **Finance (ADR-0088):** a formula that reads a finance field, directly or through a nested formula or query field, is a finance field itself, derived when the schema loads (not a setting the administrator could forget). It is hidden from readers without the ability and cannot be a display field.
- A formula field cannot be a type's display field and is not searchable in v1. A display name is cached by clients per record and shown in every link; a formula's value can differ per reader (a hidden operand, a row-hidden hop) and change without an edit of the record, which link labels and search do not follow.
- **Query fields may not read computed fields**: the check in `checkQuerySpec` that refuses query fields as the summarized, filtered or sorted field moves from `storage.kind === "query"` to `def.computed`, so it refuses formula fields too. Together with the cycle check below this makes every chain finite: formulas may read query fields and formulas, query fields read only stored fields.
- **Formula fields are refused as triggers**: in automation trigger field lists (`on: "update"` and `on: "related"` `fields`) and in webhook `fields` (ADR-0091). A formula's value writes no event, so such a rule or hook would never fire. The refusal names the stored fields to watch instead (the formula's row-local operands).

### The expression language

It lives in `packages/shared/src/formula/`: lexer, parser, type checker against a `Schema`, JavaScript evaluator, shared cases. The server's SQL compiler lives next to the filter compiler (`apps/server/src/filter/formula-sql.ts`).

**Grammar** (precedence from low to high):

```
expr    := or
or      := and ("or" and)*
and     := not ("and" not)*
not     := "not" not | cmp
cmp     := concat (("=" | "!=" | "<" | "<=" | ">" | ">=") concat)?
concat  := add ("&" add)*
add     := mul (("+" | "-") mul)*
mul     := unary (("*" | "/") unary)*
unary   := "-" unary | primary
primary := number | string | "true" | "false" | "null"
         | name "(" (expr ("," expr)*)? ")"      -- a function call
         | ref | "(" expr ")"
ref     := field ("." field)*  |  "{" field ("." field)* "}"
field   := key (":" type-key)?                   -- "entity:shot" picks a target of a multi-target link
```

- Numbers are decimal literals (`12`, `0.5`); no exponent. Strings are in double quotes with `\"` and `\\` escapes. Comparisons do not chain.
- Keywords (`and`, `or`, `not`, `true`, `false`, `null`) and function names are case-insensitive; field keys are as stored (lower case). A field whose key is a keyword is written in braces: `{not}`. Braces are allowed around any reference; the printer uses them only where needed.
- A reference is a path as in the filter language: links up to 3 hops, each a single link, `entity:shot` choosing the target type of a multi-target link, ending on any readable field of the last type.
- **Limits**: source at most 2,000 characters, at most 500 nodes, nesting at most 32; formulas may read other formula fields to a depth of 5, and the expanded expression is at most 2,000 nodes. Reading a formula field that reads back the field being defined is a cycle, refused on save with the chain (`remaining → over_bid → remaining`).

**Types**: `number`, `text`, `boolean`, `date`, `datetime`, plus `list` (only as a function argument) and `null` (the literal; it fits any type). Field types map to them:

| Field types | Formula type |
|---|---|
| number, percent, duration (seconds), currency (amount), timecode (frames) | number |
| text, longtext, url, email, color | text |
| enum, status | text (the key; comparing with a literal checks the literal against the choices or the status list on save, so `status = "fni"` is a save error) |
| checkbox | boolean |
| date | date |
| datetime | datetime |
| multi_entity, tags, multi_enum | list |
| entity | only as a path step, or in `isblank()` |
| file, image, date_ranges, link_terms | only in `isblank()` |

Query fields have their derived type; formula fields their result type.

**Operators**:

- `+ - * /` and unary `-` on numbers. Division by zero is null.
- `&` joins text; a null side counts as the empty text (so labels can be built from optional parts). Numbers are joined only through `text()`, so the format is explicit.
- `=` and `!=` on two values of the same type; `< <= > >=` on numbers, dates and datetimes only. Text has no order: a text order depends on the database collation, and JavaScript and PostgreSQL would disagree.
- `and`, `or`, `not` on booleans, with SQL's three-valued logic (Kleene): `false and null` is false, `true or null` is true, otherwise null spreads.

**Null rules**: an operator or function with a null operand gives null, except `&` (null is empty text), `and` / `or` (as above), `if` (a null condition takes the `else` branch), `coalesce`, `isblank`, `min` / `max` (nulls are skipped; all null gives null, as PostgreSQL's `LEAST` / `GREATEST`), `count` (an empty or null list counts 0) and `has` (a null list has nothing: false). A path through an empty link, a deleted record or a record the reader may not see gives null, exactly as the same path does in a filter.

**Functions** (v1; every function has shared cases for its null and edge behaviour):

| Group | Functions |
|---|---|
| Logic | `if(cond, then, else)`, `coalesce(a, b, …)`, `isblank(x)` (null, empty text or empty list) |
| Numbers | `round(x, digits?)` (half away from zero), `floor(x)`, `ceil(x)`, `abs(x)`, `min(a, b, …)`, `max(a, b, …)` (nulls skipped; all null gives null) |
| Text | `len(t)` (in characters, i.e. code points), `left(t, n)`, `right(t, n)`, `contains(t, part)` (the filter language's `contains`, same JavaScript and SQL), `text(x, digits)` (a number with exactly `digits` decimals, rounded half away from zero, no grouping) |
| Dates | `today()`, `date("2026-12-24")` (a literal checked on save), `days_between(a, b)` (whole days from date `a` to date `b`), `add_days(d, n)` (`n` truncated toward zero; a result outside years 1–9999 is null), `year(d)`, `month(d)`, `day(d)`, `seconds_between(a, b)` (datetimes) |
| Lists | `count(list)`, `has(list, value)` (a tag, a choice key; links are not compared in v1) |

- `today()` is the reader's date in their time zone on read (the time zone relative-date filters use). In automation it is the date in the writer's time zone, the one the engine already uses for the dynamic `{ "today": true }` value (`options.timeZone`, UTC when the request gives none), so the two forms always agree. A formula using `today()` is **volatile** (see Realtime).
- `now()` is left out of v1: a value that changes every second would need a refresh clock in every open grid and in the hub's judging of filtered views. `today()` changes once a day, which the client can follow (see Realtime). `seconds_between` works on stored datetimes.
- Left out on purpose: `upper`/`lower` (PostgreSQL's case mapping depends on the database collation and differs from JavaScript for Cyrillic), text ordering (same reason), working-day arithmetic (the studio calendar, ADR-0064 and ADR-0071, is not in SQL; a later function can read it), aggregates over related records (that is what query fields are for: write a query field, then use it in a formula), links as values, and regular expressions. Each can be added later with its shared cases.

**Number semantics**: numbers are IEEE doubles on both sides: `float8` in SQL, `number` in JavaScript, so `+ - * /` give the same bits.

- **One number domain, so SQL never raises where JavaScript does not.** PostgreSQL raises on `float8` overflow (`1e308 * 10`), underflow (`1e-200 * 1e-200`, where JavaScript gives 0) and division by zero; one such row would fail a whole page, filter or sort. So every number that enters an operator or function, and every result, is normalized by the same rule on both sides: not finite or larger than 10^15 in magnitude is null, smaller than 10^-15 in magnitude is 0. Inside that domain a product or quotient stays between 10^-30 and 10^30, so no `float8` operation can raise. In SQL the rule is a `CASE` around each operation (a few comparisons per row); division writes `NULLIF(b, 0)`; `round`'s `digits` is clamped to 0–10. `add_days` takes `n` only within ±3,000,000 days (`date + int` stays inside `int4` and the result inside the year range checked after), else null. Shared cases cover overflow, underflow, division by zero and out-of-range dates. `round` is written as the same formula on both sides (`sign(x) * floor(abs(x) * 10^d + 0.5) / 10^d`), never with the native `round` (PostgreSQL's numeric and JavaScript's `Math.round` round halves differently). The value served is then rounded to the field's `decimals` by one shared function, `formulaValue(def, raw)`, used by both the SQL read path and the JavaScript path. This is display arithmetic for production tracking, not a ledger; a finance formula is rounded to its currency's minor unit like any currency field.

**Errors**:

- **Static** (all checked on save, with a position: character offset and length, so the editor can underline it): syntax, unknown field or function, a path that is not a single link, wrong argument count, a type mismatch (`"a" + 1`), an unknown choice key in a comparison, a cycle, a limit. Messages are i18n keys with parameters, so the admin panel shows them translated; the API also returns the English text.
- **Run time**: there are none. Everything that could fail on a value (division by zero, a date outside years 1–9999, a number outside the domain) gives null, by the guards above, on both sides. A grid never shows a per-cell error and a filter never fails on a row. (Airtable shows `#ERROR!` in cells; null plus checks on save is quieter and matches how SQL and the filter language already behave.)

**Agreement (rule 4)**: `packages/shared/src/formula/cases.ts` holds formulas, the records of the filter cases (`CASE_SCHEMA`, `CASE_RECORDS`, extended where needed) and the expected value for each record. The JavaScript evaluator must return exactly those values in `packages/shared` tests, and the SQL compiler must return them from PostgreSQL in the server tests, after `formulaValue`. A case that cannot be made to agree means the function or operator is dropped, not that the two sides are allowed to differ.

### Values on read

- **One SQL expression per field and reader**, compiled from the parsed formula with the reader's access: each reference becomes `fieldValueExpr` (cast to the formula type), a path becomes the same correlated lookups the filter compiler writes for path conditions, under the reader's row condition on every hop, a query field becomes its `querySql` expression for the reader, a formula field is expanded inline. Every literal is a parameter; identifiers go through the filter compiler's `SAFE_NAME` checks; function names map through a fixed table.
- **Permissions (rule 3)**:
  - A formula field is a field of its type: the reader's field rights apply to it as to any field.
  - **If the reader may not see any field the formula reads** (an operand, a link on a path, the fields a nested formula or query field reads, decided transitively), **the whole value is null for that reader.** It is decided when the expression is compiled, once per reader and field, not per row. A partial value is never computed: `coalesce(secret, 0)` or `if(secret > 5, "a", "b")` would otherwise tell the hidden value apart.
  - Records hidden by a row condition on a path's hop read as null at that operand, the same as in a path filter; that reveals nothing a path filter does not already, and keeps a formula equal to the path the reader could filter on.
  - Finance formulas: see Definition.
  - Filters, sorts, group counts and summaries use the same per-reader expression (the `computed` hook of `compileFilter`, the aggregation engine's computed fields), so an order, a filter result or a count never reflects a hidden value.
- **Where values appear**: in `fields` of records read through `/api/query`, `/api/records`, record-by-id reads, CSV export and the CLI, like any visible field. Computed only for the rows returned.
- **Automation conditions** and other readers without an `Access` (ADR-0087's "as a reader with no row conditions") compile with every field visible.

### Realtime (rule 5)

Formulas fall into two kinds, decided when the schema loads and sent to clients with the schema (`FieldDef.formula: "local" | "read"`):

- **Row-local**: it reads only the record's own stored fields (directly or through nested row-local formulas) and is not volatile. This is most formulas (`cut_out - cut_in + 1`, `if(bid > 0, …)`).
  - Every path that serves a stored record without the SQL read path (realtime deltas, catch-up, agent sync, the write answer) stamps its row-local formula values with the shared JavaScript evaluator, through one server helper (`withFormulaValues`), before the record is stripped for the reader. Per reader, a formula whose operands the reader may not see is null, the same rule as on read.
  - A row-local formula's key is **always** in a stamped record, with an explicit `null` for an empty result: stored records drop null keys (`write.ts`), and the web client's `live-view.js` keeps the previous value of any computed key a record lacks (that is how query fields survive deltas), so a missing key would leave a stale value on screen.
  - The web client's "keep the old value and re-read" treatment (`live-view.js` `put`) applies only to query fields and to formulas of kind `read`; row-local formulas are taken from the delta like stored fields. This client change is part of PR 3.
  - So a delta carries the value: the grid changes with no request, and the agent's cache holds it. The cost is one evaluation per row-local formula per changed record per batch, shared by all subscribers (microseconds).
  - A view filtered by a row-local formula is judged in memory, like any field.
  - The shared cases guarantee the delta value equals the value a fresh read gives.
- **Everything else** (paths through links, query fields, `today()`): deltas carry no value, exactly as for query fields (ADR-0070).
  - The view's read types include the formula's dependency types (the types its paths go through, and those of the query fields it reads, with the reader's row conditions on them). A visible change of one sends `columns_stale`; an edit of the row itself names the row; the client re-reads the field for its visible rows (`/api/columns` with `{ field: key }`, as for query fields).
  - A view filtered or sorted by such a formula is judged in SQL and sent again after a visible change of its dependency types, at most once a second (ADR-0070).
  - Volatile formulas (`today()`) also change with the date: the client re-reads them for its visible rows when the reader's local date changes, and a view filtered or sorted by one is judged in SQL with `today()` fixed when the view starts, exactly as relative-date filters are (`hub.ts`: clients re-subscribe to move them, for example each day); the client re-subscribes such views when its local date changes.

### Performance (rule 6)

- **A page of 100 rows** with five row-local formulas: under 5 ms added on the benchmark dataset (100k tasks on 12,500 shots).
- **Filtering or sorting all tasks by a formula**: a read of every row in scope, like a filter on a non-fast field. Budget: **under 150 ms server-side** at 100k tasks for row-local formulas over column-stored fields, and under the same budget for a formula over a query field where the query field alone fits it (ADR-0070's measured numbers). Measured in `tools/bench` before the fields PR merges, reported in `docs/benchmarks/`.
- **The fallback, if a studio's formulas over 10M rows need it**: an expression index on the compiled SQL of a row-local, non-volatile formula over column-stored fields (the compiled expression is immutable `float8` arithmetic), created by the fast-filter background job (ADR-0001) when the administrator marks the formula a fast filter. Nothing is stored, only indexed. Not built until a measurement asks for it.
- **Deltas**: the row-local stamping is in-memory evaluation on records the hub already loads (`loadRecords`); no extra query.

### Automation (ADR-0087): the same language, no second one

- **A new action value `{ "formula": "<expression>" }`** in `set`: the expression is evaluated on the subject by the shared JavaScript evaluator with the engine's `follow` lookup (stored records, inside the transaction, so it sees the batch's writes), exactly where `copy` is evaluated today.
  - Checked on save: the result type must suit the target field (the same table as for formula fields; text into text, enum or status, with a literal key checked against the choices).
  - It may read stored fields, paths and formula fields that are themselves evaluable on stored records; not query fields (the stored record does not hold them; ADR-0087's rule for `copy`), and so not formulas that read them.
  - `today()` is the date in the writer's time zone, as the dynamic `today` value (see Functions). A formula field with `today()` named in a rule condition is compiled with the same time zone.
  - Finance: an expression that reads a finance field may be written only into a finance field (ADR-0087's rule for `copy`).
  - A value that comes out null clears the field, as `null` does; a value the target refuses (a key not in the list) fails the rule's savepoint and is logged, as any refused value.
- **`copy` with `add` stays**: stored rules are data and keep working. It is the same as `{ "formula": "start" }` / `{ "formula": "cut_in + 5" }` / `{ "formula": "add_days(start, 5)" }`; the rule editor offers "Formula" next to "Copy from", and new rules can use either.
- **`compute` (`add`, `append`, `remove`) is unchanged.** It is not an expression language: it is the write path's atomic change against the value under the row lock, so two concurrent increments both count. A formula `count + 1` read from the subject would lose one of them. They do different jobs and do not overlap.
- **Conditions stay filters.** A formula field can be named in a condition (compiled to SQL in the transaction through the `computed` hook, as for query fields).

### Admin UI

Decided from Airtable's formula field (the closest practice; Asana's formula fields are a click builder limited to arithmetic, Jira and Linear have no formula fields), adjusted where we can do better:

- **Field dialog, step 1** offers "Formula" next to "Query" as a kind of field. Step 2 is the formula editor:
  - a monospace text area with **autocomplete**: field labels with their keys (paths open the linked type's fields after `.`), functions with their signature. Choosing a field inserts its key.
  - **errors as you type**, from the shared parser and type checker running in the browser (served at `/shared/`): the error is underlined at its position and stated under the editor ("`status` is text and cannot be added to a number"). No server round trip for syntax and types. Airtable says only "invalid formula"; a position is the improvement.
  - **live preview**: the result type, and the values for five records of the type (the first rows the administrator sees, or a record picked by name), computed by the server through the real SQL path (`POST /api/schema/formula/check`, debounced, about 300 ms). So the preview is the authoritative value, including paths and query fields the browser does not hold, and with the administrator's permissions. A pending preview says "Checking…"; a failed request says so and keeps the last result greyed (docs/ui-states.md).
  - **reference panel** beside the editor on desktop: functions grouped as in the table above, each with a one-line description and an example, inserting on click. On a phone it is a collapsed section under the editor.
  - **format**: after the result type is known, the field types it allows (table above) with their settings (decimals, currency, fps).
- Hovering a key in the editor shows the field's label. Read-only cells in the grid and on the record page show a small "ƒ" marker in the column header and the record page label, so people know why they cannot edit it.
- All strings through i18n; the dialog works at phone width (editing formulas on a phone is not optimized, by the owner's priorities, but nothing breaks).

### API and CLI (ADR-0012)

- `POST /api/schema/formula/check` (administrators): `{ type, formula, sample?: ids }` → `{ ok, resultType, allowedTypes, errors: [{ at, length, code, params, message }], values: [{ id, display, value }] }`. Nothing is saved.
- Field create and update take `storage: "formula"` with `settings.formula`, through the existing schema routes.
- CLI:
  - `coreline schema add-field TYPE KEY --label L --formula 'bid - logged' [--type duration] [--decimals 1]` (the type defaults to the first allowed for the result), `schema update-field TYPE KEY --formula '…'`;
  - `coreline formula check TYPE 'EXPR' [--id ID…]` prints the result type, errors with a caret under the position, and the values;
  - values show in `coreline query` and `coreline get`; `--filter` and `--sort` accept formula fields;
  - `coreline automation` accepts `{ "formula": … }` values (part of the rule JSON).

### Code shape on the server

Sixteen places branch on `storage.kind === "query"` today (reads, writes, aggregation, realtime, rollups, duplicates, templates, field jobs). Most of them mean "computed, not stored": they move to `def.computed` (true for both kinds), and only the places that build the value branch on the kind. The `computed` hook of `compileFilter` and the aggregation engine get a single `computedSql(alias, owner, def)` that returns `querySql` or the formula's SQL.

### Delivery (each a small PR, branch `stage/p36-formula-*`)

1. **ADR** (this document), `stage/p36-formula-adr`.
2. **The language**, `stage/p36-formula-language`: `packages/shared/src/formula` (lexer, parser with positions, type checker over a `Schema`, JavaScript evaluator with a `RecordLookup`, `formulaValue`, printer), the shared cases, and the server's SQL compiler passing the same cases against PostgreSQL. No schema integration yet.
3. **Formula fields on the server**, `stage/p36-formula-fields`: migration 0041; meta (storage kind, parsing on load, references guard, finance derivation, row-local and volatile classification, cycle check); values on read with permissions; filters, sorts, groups and summaries; writes refused; realtime (row-local stamping in deltas, catch-up and agent sync; dependency types, `columns_stale` and resends for the rest); `POST /api/schema/formula/check`; CLI; the benchmark.
4. **Admin UI**, `stage/p36-formula-admin`: the editor with autocomplete, errors, preview, reference panel and format; read-only cells and the marker; i18n, phone check, screenshots.
5. **Automation**, `stage/p36-formula-automation`: the `formula` action value (validation, engine, rule editor option, CLI), cases for formulas over stored records in rules.

## Amendment 2026-12-24: details settled while building the language (step 2)

Building the parser, the evaluator and the SQL compiler against the shared cases changed these details. Where this section and the text above differ, this section holds.

- **`isblank` tests a value as its formula type**, as every other use does (a stored number outside the domain reads as null, so it is blank); lists, links and files are tested as stored.
- **The number domain is applied with a rule that references its operand once.** The rule above ("smaller than 10^-15 in magnitude is 0", written as a `CASE` around each operation) repeats the operand three times in SQL, so nested operations grow the SQL exponentially, and a per-operation subquery or SQL function costs about 0.2–1 µs a row. The rule now is: a number whose magnitude is **at least** 10^15, or that is not finite, is null; then the bits below 2^-500 are dropped, truncated toward zero, so a magnitude below about 3e-151 is 0 and every number from about 1.4e-135 up is kept exactly. In SQL: `trunc(NULLIF(NULLIF(LEAST(GREATEST(x, -1e15), 1e15), 1e15), -1e15) * 2^500) * 2^-500 + 0` (scaling by a power of two is exact; `+ 0` turns -0 into 0), about 40 ns a row on PostgreSQL 16; in JavaScript `Math.trunc(x * 2**500) * 2**-500 + 0`. Inside the domain a product or quotient stays between 1e-302 and 1e166, so no float8 operation can raise. A decimal grid (for example 10^-15) was tried and refused: `x * 1e15 / 1e15` changes ordinary values such as 4.07 in the last bit; conversion through `numeric` costs 0.7 µs per operation.
- **Clamps never cast an unbounded number**: they use the strict `float8larger` / `float8smaller` (a null stays null, which `LEAST` / `GREATEST` would skip). So `add_days` needs no separate ±3,000,000 rule: `n` is truncated and clamped to ±3,652,059 days (any larger count leaves years 1–9999 from any date), the day number is computed in `int`, and a result outside years 1–9999 is null; nothing reaches PostgreSQL's date range. `round`'s and `text`'s digits are truncated and clamped to 0–10; `left` / `right` take a count truncated and clamped to 0–2^31-1, so a negative count gives empty text.
- **An operand used twice** (`round`, `text`, the field's final rounding) is repeated when its SQL is short, and otherwise bound once in a subquery with `OFFSET 0` (about 0.17 µs a row), so no formula's SQL grows faster than its source.
- **The field's rounding is part of the compiled SQL**, not only of the read path: the expression served for a number field with `decimals` ends with the same half-away-from-zero rounding, and a text result ends with `NULLIF(x, '')`. So a filter, a sort and a group by a formula see exactly the value shown. `formulaValue(def, raw)` does the same in JavaScript and also reads the SQL row value (dates and date-times are selected as text by `formulaOutputSql`; date-times are served in one canonical form: seconds always, a fraction only when not zero, without trailing zeros).
- **Empty text is served as null** (a formula field never holds ""); inside a formula, "" is still a value distinct from null (`code = ""`, `coalesce`), and `isblank` treats both as blank.
- **`text(x, digits)` is null past 15 digits in all** (`abs(x) * 10^digits` at least 10^15): beyond that, integers are not exact in a double and the two sides could print different digits.
- **`seconds_between` gives whole seconds, truncated toward zero.** Date-times are compared to the microsecond on both sides (JavaScript parses the text into BigInt microseconds; `Date` has milliseconds only).
- **`min` / `max` take dates and date-times too** (all arguments of one type). `round(x)` without digits rounds to a whole number.
- **`x = null` is a static error** (`formula.error.compareNull`, "use isblank()"): it is always null, never what the administrator meant.
- **`has(list, null)` is false**, as `has(null, value)`; `contains(t, "")` is true for any text (the filter language refuses an empty part; a formula's part can be an expression that happens to be empty).
- **`contains` ignores case by one fixed table on both sides**, not by the filter language's `ILIKE`: JavaScript's `toLowerCase` knows context (Greek final sigma) and PostgreSQL's `ILIKE` lowercases each character by the database collation, so `contains("ΟΔΟΣ", "σ")` came out false in JavaScript and true in SQL. The table maps the capitals of ASCII, Latin-1, Greek (with final sigma counted as sigma) and Cyrillic (Russian, Ukrainian, Serbian and others) to their small letters, one code point to one; SQL applies it with `translate()` and tests with `strpos`, so no `LIKE` escaping is needed and nothing depends on the collation. Characters outside the table compare exactly (`İ`, title-case digraphs). The filter language's `contains` has the same divergence for such characters; that is a separate item.
- **Nesting** counts each parenthesized expression and each function argument as one level (the whole formula is the first), so 31 nested `if` calls are allowed; unary operators do not count (the 500-part limit bounds them).
- **Number literals** are digits with an optional decimal part and must be below 10^15.
- **Error codes** are i18n keys `formula.error.*` with parameters (`packages/shared/src/formula/messages.ts`), mirrored in `apps/web/src/locales/en.json` (a shared test keeps the two equal); every error carries `at` and `length`. Syntax errors stop at the first; type errors are collected, one per mistake.
- **The checked formula** (`checkFormula`) also returns what step 3 needs: every reference with its path (`refs`, for dependency types, the references guard and the row-local classification), the choice literals it names (`choices`), and whether it uses `today()` (`volatile`).
- Not in step 2, as planned: the depth-5 limit on formulas reading formulas, the 2,000-node expanded limit and the cycle check need formula fields in the schema; they come with step 3.

## Amendment 2026-12-24: details settled while building formula fields on the server (step 3a)

Step 3 is delivered in two PRs: **3a** (`stage/p36-formula-fields`: migration, meta, values on every read path, permissions, refusals, the check route, CLI, benchmark) and **3b** (row-local stamping in deltas, catch-up, agent sync and the write answer, and the web client's `live-view.js` change). Where this section and the text above differ, this section holds.

- **Formulas reading formulas** are checked by `analyzeFormula` in `packages/shared/src/formula/graph.ts` (so the editor of step 4 can run it): a formula may read formula fields **five levels below it** (`FORMULA_NESTING`: the formula fields in a chain under the one defined), at most 2,000 parts with every nested formula expanded, no cycle back to the field (the chain is named: `label → frames`). New error codes: `formula.error.cycle`, `nestedTooDeep`, `expandedTooLarge`, `brokenFormula` (a nested formula that no longer checks). The analysis also gives what step 3 classifies by: every field read with nested formulas expanded (`reads`), the types paths reach (`hops`), `volatile` (today(), also through a nested formula) and `local`.
- **An edit is refused when it would break another formula**: a formula field's value type cannot change while another formula reads it, and an edit that would push a reader past the nesting or size limit, or into a cycle, is refused naming that reader.
- **A formula field can change its field type** among those its result allows (`type` in the field patch, formula fields only; `coreline schema update-field … --type`). Display settings carry over while the type stays.
- **Retiring what a formula reads** (a field, a nested formula or query field, a type on a path) is refused naming the formula, the guard query fields have. Choice keys and link targets already cannot be removed from a field (only hidden or added), so no further guard is needed for them.
- **The schema served to readers** carries `formula: "local" | "read"` per formula field, and `settings.formula` (the source) only for a reader who may read every field it reads, so the text names no field they may not see. Administrators always get it.
- **Role rule conditions on a formula field still grant nothing**, as for query fields (`usesComputed`): row conditions are compiled on many paths without a reader's computed expressions. Allowing row-local formulas there is a later step.
- **Summary columns** (`{ summary }` column specs, ADR-0020) refuse computed fields, as they refuse query fields; the summary row, group counts, panel sections and group-by take formula fields (aggregation through `computedSql`).
- **Facet counts cache** keys include the reader's date, so a formula with `today()` is not served yesterday's counts.
- **Realtime until 3b**: formula values are re-read as query fields are. A subscription to a type with formula fields the reader sees names an edited row in `columns_stale` (`formulaOwn`), dependency types (`hops`, query fields read) send `columns_stale` with the type, and a filter or sort by a formula field is judged in SQL with the type itself counted as a dependency (a requery after a visible change, at most once a second). 3b moves row-local formulas into deltas and to in-memory judging.
- **`POST /api/schema/formula/check`** takes `{ type, formula, field?, sample?, fieldType?, decimals?, timeZone? }`: `field` is the field being edited (a reference back to it is a cycle), `fieldType` and `decimals` round the preview values as the field will. A refused field create or update answers 400 with `error.formulaErrors` (the positioned errors) beside the message.
- **Schema import** creates formula fields after query fields, in rounds, so one reading another in the same document waits for it.
- **The SQL of nested computed fields**: one `computedSql(ctx, alias, owner, def)` (`apps/server/src/data/computed.ts`) serves query and formula fields to the select list, filters, sorts, aggregation and nested references, with the per-reader null decided transitively (`formulaReadable`, cached per access).

## Amendment 2026-12-24: row-local formulas in realtime (step 3b)

Built as the Realtime section describes; where it and this section differ, this section holds.

- **One helper module**, `apps/server/src/data/formula-values.ts`: `withFormulaValues(type, record)` stamps every row-local formula of the type into a stored record with the shared evaluator and `formulaValue` (nested formulas first, so an outer one reads their rounded values as the SQL does), every key present, `null` for an empty result; `recordForReader(schema, access, record)` cuts a stamped record to the reader's fields and nulls the row-local formulas whose operands they may not all see (`formulaReadable`; the list is cached per reader, schema version and type); `servedRecord` does both.
- **Where**: the hub stamps in `loadRecords`, once per batch for every subscriber, and every record it sends (deltas, catch-up after `since`, membership refreshes, recomputed views) goes through `recordForReader`. The write answer and the record in a 409 go through `servedRecord` (`write.ts`), with or without an access. The agent caches what deltas carry, so it holds the values too.
- **Filters on the record's own row-local formulas are judged in memory**, on the reader's record (so a hidden operand gives null, as in SQL); a filter or sort on them no longer makes the view re-sent after a change (`filterComputedTypes(…, { rowLocal: false })`). A sort by one behaves as a sort by a stored field: a changed row stays in place until the view is subscribed again. A row-local formula at the end of a path is still judged in SQL.
- **`formulaOwn`** (the edited row named in `columns_stale`) now covers only formulas of kind `read`.
- **The web client** keeps old values and re-reads only for `rereadFields(type.fields)` (`apps/web/src/lib/schema.js`): query fields and `read` formulas. `formula: "local" | "read"` is in the client's field type.
- **Measured** (`docs/benchmarks/2026-12-24-formula-realtime.md`): delivery with five row-local formulas for 500 clients within the noise of the same run without them; stamping 3.5–5.7 µs a record.
- **Not in 3b**: the client re-reading `today()` formulas and re-subscribing views filtered by one when the reader's local date changes (they refresh on the next subscription and after a change of the row, as before).

## Amendment 2026-12-24: the admin editor (step 4)

Built as the Admin UI section describes; where it and this section differ, this section holds. Decided from Airtable's formula editor (suggestions in a list under the input, a function reference beside it) and the usual code-editor practice (VS Code, Linear's filter input) for keyboard handling.

- **One logic module, tested under Node**: `apps/web/src/lib/formula-editor.js` (`checkInBrowser`, `caretContext`, `completions`, `applyCompletion`, `fieldAtCaret`, `errorRuns`, `FUNCTION_REFERENCE`, `createPreview`, `previewRows`, the format helpers); `components/admin-formula-field.js` draws it. The browser check is the shared `checkFormula` plus `analyzeFormula` with a lookup over the schema's formula sources, exactly what the server's `checkFormulaDefinition` runs, so cycles and nesting are reported while typing too. No second checker: the tests compare the browser result with the shared checker's for the same sources.
- **Underline**: the text area is transparent over a mirror of its text in which the error's characters are marked (wavy underline); an error at the end (the formula ends too early) marks one space past it. Each error is listed under the editor as "Line 1, column 24: …", and clicking the place selects those characters.
- **Suggestions** open as the administrator types a name or after a dot, and with Ctrl+Space; ↑ ↓ move, Enter or Tab inserts, Escape closes the list (not the dialog). The list sits under the text area at full width, not at the caret: it stays readable on a phone and never covers what is typed. Fields are matched on key, label start, a label word, and (from two letters) anywhere; the type's own fields come before the system fields; a link to several types offers one entry per target (`parent:asset`); a key that is a keyword is inserted in braces; the field being edited is not offered. Functions are matched on their name and inserted with their parentheses, the caret between them. A word already typed in full closes the list.
- **"Hovering a key shows the field's label" became a caret line**: under the editor, the field the caret is on ("cut_in: Cut In (Number)"). Hover does not exist on touch screens and cannot reach text under a text area; the caret line works with the keyboard, the mouse and a finger.
- **Preview states** (`createPreview`): no request while the formula is empty or fails the browser check ("Fix the formula to see its values"); a request 300 ms after the last change; "Checking…" only once the wait passes another 300 ms (no flicker), with the last answer kept on screen meanwhile; a late answer to an older formula is dropped; a failure says so with Try again and keeps the last values greyed; no records gives an empty state naming the type; a server refusal (the schema changed since it was loaded) lists the server's errors. Values are formatted as the field will show them (`formatValue` with the chosen type and settings); the server rounds them with the chosen decimals.
- **Format** ("Show as"): the field types the result allows, the first by default; number and currency take decimals (empty means as computed), currency starts as USD with 2 decimals, timecode at 24 fps. Changing the formula keeps the chosen type while the result still allows it. When editing, the formula and format are sent only when one of them changed; a display setting cleared on the same type is sent as null so the server removes it.
- **Reference panel**: the dialog's side panel (`openForm`'s `aside`), open on wide screens and closed under the fields on a phone; every function of the language with its signature, a one-line description and an example (a test keeps the list equal to `FUNCTION_NAMES` and checks every example), and the operators. A click inserts the function at the caret.
- **The "ƒ" marker** is drawn after the label in grid column headers and on the record page for every formula field (`formulaMarker` in `ui/fields.js`), titled "Formula: worked out from other fields, so it cannot be edited".
- No server change: the editor uses `POST /api/schema/formula/check` and the field routes of step 3a, so no new CLI command.

## Amendment 2026-12-24: formulas as automation values (step 5)

Built as the Automation section describes, with these changes; where they differ, this section holds.

- **Evaluated in SQL, not by the JavaScript evaluator.** The engine compiles the formula with the server's formula compiler (`compileFormula`, the `computed` hook of `computedFor` with no `Access`: rules run as the system, every field visible) and reads it with one `SELECT` per subject and action (all of the action's formulas as columns), inside the write transaction, after the subject is locked and just before the action's write, as `copy` reads its path. It is evaluated once on the subject and the value is written into every target of the action. Reasons: the SQL path is the authoritative value a fresh read gives (the shared cases bind the two sides together anyway); it reads paths, nested formulas of both kinds and query fields with no second evaluator wired to an asynchronous `follow`; and it sees the batch's own writes, since it runs in the same transaction. The cost is one statement per action with formulas per subject, the same order as `copy`'s one statement per hop.
- **So query fields, and formulas that read them, may be read.** The restriction above ("not query fields") came from evaluating on the stored record; with SQL it is gone. Their value is counted from the rows as the transaction sees them, the same value a rule condition on that query field sees. `copy` keeps its restriction (it reads stored values).
- **Target types** (`TARGET_TYPES_FOR_RESULT` in `automation/rules.ts`): number into any number type (percent, currency, duration, timecode); text into text, long text, URL, e-mail, choice and status; boolean into checkbox; date into date; date-time into date-time. Anything else is refused on save (`formula.error.targetType`, over the whole formula). There are no conversions; write `text(x, 0)` or `date("…")` when one is wanted.
- **The result takes the target field's form** through the shared `formulaValue(target, raw)`: a number is rounded to the target's `decimals`, empty text becomes null, date and date-time text are checked and made canonical. Then it goes through the write path's validation like any value: a key not among a choice field's keys, a malformed URL or e-mail fails the rule's savepoint and is logged, as any refused value. Null clears the field (a checkbox stores it as unchecked).
- **Choice literals are checked on save**: a text literal the formula can give as its value (itself, or a branch of `if` or `coalesce`, nested) that is not a key of the target choice or status field is refused with its place (`formula.error.unknownChoice`).
- **Finance**: a formula that reads a finance field, a field that reads one (`readsFinance`: formulas and query fields), or a path through a finance link, may be written only into a finance field (`formula.error.targetFinance`).
- **Positioned errors on save.** The rule's 400 lists problems as before (`at`: a JSON pointer into the definition, ending in `/formula`; `message`: English text with the character position) and a formula problem also carries `formula: { at, length, code, params }`, the shared checker's error (the codes are `formula.error.*` i18n keys). The checker is the formula fields' one (`checkFormulaDefinition`: parse, types, nesting through formula fields, size), with no field being defined (so no cycle can arise). `{ "formula": … }` takes no other key; an empty formula is refused.
- **today()** is `todayIn(options.timeZone, now)`, the writer's time zone as for `{ "today": true }`, with the engine's one `now` for the whole cascade.
- **Admin UI.** The rule editor's value mode select offers "Formula" for the target types above: a code text area (line breaks kept), checked as it is typed by step 4's browser checker (`checkInBrowser` in `lib/formula-editor.js`: syntax, types, nesting) plus the target type (`formulaTargetError`), each error as "Line L, column C: message" with its line and a caret under the place (`aria-invalid`, `aria-describedby`). After a refused save the server's errors for a formula (choice keys, finance, anything the browser does not check) are shown while that formula is unchanged: they are kept with the source they were about, so an edit, or another formula moving to the same place when an action is removed, drops them. Autocomplete, the reference panel and a value preview came in step 5b (below); "Test on a record" shows the value a formula writes.
- **CLI.** No new command: `coreline automation create|update|test --file` send the rule JSON as before; a refused formula's problems come back with `pointer`, the formula and a caret line, as `coreline formula check` prints them.

## Amendment 2026-12-24: the client follows the date

Closes the open item of step 3b: the web client re-reads `today()` formulas and re-subscribes views judged with the date when the reader's local date changes.

- **The schema says which formulas use `today()`**: `describeSchema` adds `volatile: true` to such a field (also through a nested formula). It names no operand, so it is sent to readers who may not read the formula's source.
- **When the date changes** (`apps/web/src/lib/local-day.js`, `watchLocalDay`): a timer for one second after the next local midnight, at most an hour ahead (a clock or time zone change is noticed within the hour), and a check when the tab is shown, focused or restored (a hidden tab's timers are throttled, a laptop sleeps through midnight). Only a change of the local date fires it.
- **What it does** (`ViewCache.dayChanged` in `lib/view-cache.js`, wired once in `lib/views.js`):
  - A view whose filter or sort moves with the date (`movesWithDate`: it names a volatile formula, directly or as a path step, or a relative date: a relative operator or a `{ "unit": … }` value) is asked for again with `resend`: the server judges it with the new date and sends the id list and the records changed since; the id list makes every row with computed fields be read again. Relative-date views gain this too (`hub.ts` said clients re-subscribe them).
  - Columns through links (ADR-0020) whose path names a volatile formula are marked stale and fetched again for the shown rows.
  - Any other view with volatile fields marks its held rows to be read again (`LiveView.rereadVolatile`): the shown rows are read now by id, the rest when shown, keeping their values on screen until then; a read already on its way is repeated. No id list, no page reload, nothing for views without such fields.
- Not covered: grid summaries, facet counts and dashboard widgets over a volatile formula refresh on their next load (after any change, a filter change or a page open), not at midnight.

## Amendment 2026-12-24: the rule editor's formula input (step 5b)

- **One formula input, two editors.** Step 4's text area, underline, suggestions, caret line, error list, function reference and preview are `apps/web/src/components/formula-input.js` (`formulaInput`, `formulaReference`, `formulaPreview`); the formula field editor adds the format ("Show as"), the rule editor adds the target type and the save's errors (`ruleFormulaProblems`). The rule editor's "Line L, column C" with a caret line under the text area gave way to step 4's underline and clickable place.
- **Placement in the rule editor**: the formula takes a line of its own under the field and its mode, then the hint, the preview, and the reference as a closed section (the dialog's side panel holds "Test on a record", and a rule can have several formulas).
- **Preview**: the value the rule would write on the first five records of the subject type the administrator sees, through `POST /api/schema/formula/check` with no server change. Values are shown as the target field shows them when the result can be a field of its type (`targetFormat`: a currency target with its currency and decimals; the server rounds with its decimals as the engine does), else as the result's first type (text into a choice field shows the key written). The preview runs with the administrator's access while the rule runs as the system; administrators see every field, so the values agree. A formula with any error shown, the save's included, is not previewed. "Test on a record" stays the way to see a value on one chosen record with the rule's cascade.

## Consequences

- One expression language serves formula fields and automation values; filters stay the one condition language. The JavaScript evaluator and the SQL compiler are held together by shared cases, as the filter language is.
- Formulas are free on writes and correct per reader: a value, a filter, a sort and a count agree for every reader and never reveal a hidden field. The cost is on whole-type filters and sorts by a formula, measured against the 150 ms budget, with an expression index as the written fallback.
- Most formulas update in deltas with no request; formulas over links, query fields or the date behave like query fields (a re-read after a notice).
- No value history and no events for values: a formula's history is the history of its operands, and editing a formula changes every value at once (Airtable behaves the same; the schema event records the edit).
- The language is deliberately small; every added function needs shared cases that both sides pass. Collation-dependent text operations are out until the database collation is fixed by an ADR.
- Not in this decision: formulas in saved views as ad hoc columns (define a field instead), formulas over related records (use a query field), working-day arithmetic, a click builder for non-administrators (roles later, per the owner).
