# ADR-0088: Money: finance fields, rates, costs and budgets

- Status: accepted
- Date: 2026-12-23

## Context

The owner decided on 2026-12-23 that Coreline tracks money. A producer wants to know, per project and per shot or asset:

- what the work cost so far: time logged × what an hour of that person costs;
- how that compares with the budget: budget, spent, remaining, variance, burn over time.

ShotGrid has currency fields and leaves costing to scripts. Ftrack has per-user and per-role rates and project budgets. Kitsu has budgets with salaries per person and per department. Harvest and Float keep an internal cost rate and an optional bill rate per person, with history by effective date. All of them treat rates as sensitive: an artist does not see a colleague's salary, and often not the shot budget either.

What already exists:

- A `currency` field type (ADR-0019, shown as "Money"): `settings.currency` (an ISO code) and `decimals`. It is stored as a JSON number and, in a fast-filter column, as `numeric`. Sums are SQL `numeric`, so they are exact.
- Time logs are ordinary records (ADR-0059). Their type and fields come from `tasks.model.timeLogs` (`task`, `person`, `date`, `duration` in seconds).
- Summary columns (ADR-0020), the aggregation engine with link paths (ADR-0048), and column summaries in group footers (plan F3).
- Roles with rules per type and field, plus role abilities (`project_views`, `project_layouts`).

Constraints:

- Rule 1: no hardcoded entity types. Money fields go on any type, and the time log type comes from settings.
- Rule 2: every change writes a journal event.
- Rule 3: a rate or a cost never appears in any response, event or cache for a reader without the right.
- Rule 5: realtime deltas. Rule 6: performance budgets.
- ADR-0012: a CLI command for each new server capability.
- ADR-0084: CSV export must respect the same rights.

## Options considered

### 1. How amounts are stored

1. **Integer minor units** (cents) in a new field type. This is exact in JavaScript too. But the minor unit differs per currency (JPY 0, USD 2, BHD 3), and it would be a second money type next to `currency`. Existing values, CSV import and export (ADR-0063, ADR-0084), bulk `add` and the clients' number handling would all need a conversion.
2. **Keep `currency`: a decimal amount rounded to the field's `decimals`.** SQL stores and sums it as `numeric`, which is exact. JSON carries it as a number. A JavaScript double holds every amount with 2 decimals exactly up to about 90 trillion, so display is safe. Where code adds amounts it works in integer minor units (see "Arithmetic").
3. **Float arithmetic** anywhere: rejected (0.1 + 0.2).

**Chosen: 2.** A currency field without `decimals` now rounds to the currency's minor unit, taken from `Intl.NumberFormat`, for example 2 for USD and 0 for JPY. Existing values with more digits stay as they are until they are written again.

### 2. Multi-currency

Each money field has one currency. Rates have no currency of their own: they are in **the currency of the cost field** (below), which is the studio's money currency. Budgets that are compared with costs must use that currency; saving the money model checks it.

Currency conversion (FX rates by date, mixed-currency sums) is not built. It would need a rate source, a rule for which date converts, and footers that cannot simply add. A studio that bills in two currencies keeps two bill fields. This is recorded as later work.

There is no separate "studio currency" setting. A setting that could disagree with the cost field would only add a check. The admin panel offers the cost field's currency as the default for new money fields.

Changing the cost field's currency relabels the amounts. It does not convert them, and the field dialog says so.

### 3. Who may see money

1. **Only role rules** (field lists). A role that grants "every field" on time logs, as the starter `producer` and `lead` roles do, would show the new cost field to everyone holding it, the moment the field is added. One forgotten field list is a salary leak.
2. **A separate permission system for money.** A second model to explain, with checks on every path.
3. **A `finance` role ability plus a `finance` flag on fields. Chosen.**
   - A field with `settings.finance: true` is visible and editable only to administrators and to people who hold the `finance` ability through a studio-wide role assignment. Their ordinary rules must also grant the field.
   - "Every field" in a rule never includes a finance field for a person without the ability.
   - The check sits in `compileAccess`. Finance fields are removed from the restricted schema there. So every path that already strips hidden fields strips them too, with no new code per path:
     - `/api/query` and records;
     - summaries, aggregates, facets and query fields;
     - history and activity;
     - realtime deltas, the agent's sync and the web cache;
     - CSV export (ADR-0084), filters and sorts (a finance field is an unknown field to others);
     - the schema itself: others do not learn that the field exists.
   - A finance field cannot be required (others could not create records) or be a type's display field.

A finance ability held only through a project role does not count in v1. Field visibility is per type, not per row (ADR-0009). "Sees money only in project P" would need per-row stripping on every path. Project producers who see only their own project's money are recorded as later work. This is the same gap as per-row field rights in general.

A role row condition that an administrator writes over a finance field ("tasks where cost > 1000") could let a holder of that role infer something. Administrators author those conditions. The role editor warns when a condition names a finance field.

### 4. Where rates live

1. **An entity type in the schema** (rate records). This brings grid, CSV, undo and history for free. But the cost engine would need a settings contract for its fields anyway. A sensitive type needs a type-level finance flag. And rates would sit next to production data in search, the Trash and copied project settings.
2. **A system table `rates`, edited through its own API. Chosen.**
   - Rates are configuration, like roles and settings.
   - The API is short: list, set, delete. It is guarded by the `finance` ability. Every change writes a `_rate` journal event in the same transaction.
   - The journal API is for administrators only, and `_rate` events reach no other reader.

A rate row:

- `subject`: a record reference `(type, id)`: a person, a department, a step, any record.
- `effective_from` (a date).
- `unit`: `hour` or `day`.
- `cost`: the internal cost rate.
- `bill`: an optional bill rate.
- `note`.

Amounts are `numeric(18,4)` and never negative. A rate holds from its date until the subject's next rate. `(subject, effective_from)` is unique. Deleting a row makes the previous rate hold again. That is the rate history: corrections are ordinary edits, and the journal keeps every previous value.

**Which rate applies** is data. The money model lists paths from the time log, for example `rateFrom: ["person", "person.department"]`. For each log, the first path whose record has a rate effective on the log's date wins. So per-person rates fall back to department ("role") rates, and a studio can add `task.step` or anything else without code. A day rate is divided by `hoursPerDay`, which defaults to 8.

### 5. Cost: stored or computed

1. **Computed at read time** (log × rate looked up by date in every summary, aggregate, footer and export). Each of those engines would need a rate join. Every grid page with a cost column would pay for it. Filters and sorts on cost would be impossible.
2. **Stored on each time log. Chosen.**
   - The money model names a currency field on the time log type, `cost`, and optionally `bill`. Both must carry the finance flag; saving the model refuses them otherwise.
   - The server writes them.
   - From then on, cost is an ordinary money field. The task's cost is a summary column (time log via task, sum of cost). A shot's cost is an aggregate grouped by `task.entity`, and the project's cost is grouped by `project`. Group footers sum it. Filters, sorts, CSV export and realtime `columns_stale` work as for any field, under the finance check.
   - Nothing is computed per read.

**Keeping stored costs correct.** This is a journal follower, the same pattern as the status rollup automation (ADR-0058):

- **Cursor and locking.** A cursor row, `money_cursor`, is locked with `FOR UPDATE SKIP LOCKED`, so several server processes never write twice. The follower wakes on the `events` notification and on a timer.
- **What triggers a recompute:**
  - a create, update or restore of a time log that touches its duration, its date or a field on a rate path;
  - a change to a field along a rate path on another type, for example a person's department;
  - any `_rate` event. This recomputes the logs whose rate path reaches the subject and whose date is on or after the changed `effective_from`.
- **The computation.** For the affected logs, the follower resolves the rate paths and computes `cost` and `bill`. It writes only where a value differs: an ordinary journaled update by the server (actor null, `source: "cost"`, ADR-0079), in batches of 500 per transaction.
  - A log changed meanwhile (version conflict) is read again.
  - A log with no applicable rate gets `cost: null`. The budget view counts such logs as "hours without a rate", so a missing rate is visible and not silently zero.
- **Writes to these fields from anyone else are refused.** The cost and bill fields carry a second field flag, `settings.readOnly: true`, which saving the model requires. No one may edit a read-only field in place, administrators included; only the server's own writes (no access context) set it. The flag is generic: automation-owned fields (ADR-0087) can use it too.
- **Large recomputes are queued.** Affected log ids go into `money_pending` (one row per log) in the same transaction that advances the cursor. The follower then takes them 2,000 at a time and writes in chunks of 500, so a retroactive rate change over a year of logs never runs as one transaction. `GET /api/money/status` reports the queue, the last run and the last problem; `POST /api/money/recompute` queues every live log, or one project's.
- **A change of `money.model` or `tasks.model` queues every live log.** A schema change that breaks or repairs the model does not: costing switches off with a reason in the status, and `coreline rates recompute` re-runs it once fixed.
- **A query field (ADR-0070) that reads a finance field counts as one.** It is hidden from readers without the ability, in the same place as the field it reads.

The cost of a new log appears a moment after the log itself, as a realtime delta. A cost cell that is empty while its log is younger than a few seconds is shown as pending, not as "no rate". A cost computed in the write transaction would be immediate. But the same calculation would then exist twice, once in `applyBatch` and once in the follower for rate changes. One path is simpler and is the same for imports, undo and the agent.

**Arithmetic.** Cost is computed in integers, in `packages/shared/src/money.ts`:

- duration in seconds × rate in ten-thousandths ÷ (3600 × hours-per-day factor), rounded half away from zero to the cost field's minor unit;
- with `BigInt`, so no float ever touches money;
- the same function serves the server and any client preview.

Footers and the budget view add minor units as integers.

### 6. Budgets

- Budgets are money fields on any type: `project.budget`, `shot.budget`, `asset.budget`. The money model lists them with the path from the time log that reaches a record of that type: `budgets: [{ type: "project", field: "budget", path: "project" }, { type: "shot", field: "budget", path: "task.entity" }]`.
- The budget fields must use the cost field's currency.
- The budget fields need not be finance fields: a studio may show budgets to supervisors. The admin dialog suggests the flag.
- Spent is the sum of `cost` over the logs whose path reaches the record. It comes from the aggregation engine under the reader's rights.
- Remaining is budget − spent. Variance is spent − budget, positive when over. Burn is spent ÷ budget.
- Burn over time is cost per week over the project's logs.

`GET /api/money/budget?project=ID[&type=T]` (finance only) answers:

- the project's budget, spent, remaining and burn;
- hours and the number of logs without a rate;
- cost per week, as a cumulative series;
- per budgeted type, its records with budget, spent, remaining and variance, ordered by variance, at most 500.

It runs one aggregate per budget entry, plus one weekly aggregate.

### 7. The money model setting

The studio setting `money.model` (ADR-0015, journaled; readable through `GET /api/ui-settings` filtered as `tasks.model` is):

```json
{ "cost": "cost", "bill": null, "rateFrom": ["person", "person.department"], "hoursPerDay": 8,
  "budgets": [{ "type": "project", "field": "budget", "path": "project" }] }
```

- It needs `tasks.model.timeLogs` (ADR-0059). The time log type and its date, duration and person fields come from there. The duration must be a `duration` field (seconds); a plain number would leave its unit to guess.
- Saving checks the following:
  - `cost` and `bill` are stored currency fields of the time log type with the finance and read-only flags, in one currency.
  - `rateFrom` paths are single-link paths from the time log, at most 3 hops.
  - Each budget is a currency field in the cost field's currency, and its path from the time log ends at the budget's type.
  - `hoursPerDay` is between 1 and 24.
- A reader without the finance ability gets `money.model` as null.
- A model that no longer fits the schema switches off costing. The follower stops writing and logs why. Nothing else breaks.
- The starter setup (ADR-0044) adds, for new servers:
  - a `cost` field (finance, read-only, in USD) on time logs;
  - a `budget` field (finance) on projects;
  - a `finance` role holding the ability plus view rights on time logs and projects;
  - `money.model` filled.

  Existing servers set these up by hand, and `docs/STATUS.md` says how.

### 8. Realtime and cache

- Cost updates are ordinary record events, so open grids get deltas (rule 5). Summary and footer columns over cost refresh through `columns_stale`, as for any field.
- `_rate` events are not sent to sockets. The rate editor refreshes after its own save and shows the follower's progress from `GET /api/money/status` (finance only: pending logs, last run, last problem), so no reader without the ability is ever notified of a rate change.
- A change to a person's roles or to a role's abilities already bumps the permissions version. The next read recompiles access, and an open socket re-checks its subscriptions, as for any rights change.

### 9. Web

- **Money cells.** Amounts are formatted by the reader's locale with the field's currency, and right-aligned with tabular figures. Footers sum in integer minor units. A pending cost (a fresh log) shows a spinner, and "no rate" shows an em dash with a tooltip.
- **Admin.**
  - The field dialog has a "Finance field" switch.
  - The role editor has a "Finance" ability, explained as "sees finance fields and edits rates".
  - Admin → Rates is the rate editor. It lists subjects (people, departments, whatever `rateFrom` reaches) with their current rate and history. A new rate takes an effective date. A change shows how many logs will be recomputed, then the follower's progress until it is done (`docs/ui-states.md`: a long operation stays visible to the end).
- **Project budget view** at `/projects/:id/budget`, for finance holders:
  - cards for budget, spent, remaining and burn %;
  - a cumulative cost line against the budget line;
  - a table per budgeted type with variance;
  - the "hours without a rate" warning, with a link to the logs.

  Every state is designed: loading, empty (no model, no budget, no logs), error with retry. On desktop first; on a phone the cards stack, and the table becomes cards.
- All strings go through i18n.

### 10. CLI (ADR-0012)

- `coreline rates list [--subject TYPE:ID] [--history]`
- `coreline rates set TYPE:ID AMOUNT [--from DATE] [--unit hour|day] [--bill AMOUNT] [--note TEXT]`
- `coreline rates delete ID`
- `coreline rates recompute [--project ID]`: re-runs costing for logs, for example after the model changed.
- `coreline budget PROJECT [--type TYPE]` (JSON, as every command prints)
- `coreline settings set money.model=JSON`, as for other settings.

### 11. Automation rules (ADR-0087)

Money fields are ordinary fields, so conditions such as "a shot's budget is under 10000" are filters, and actions can set a money field. When automation reads or writes finance fields, it must run with the rights of the person who authored the rule. A rule authored by someone without the finance ability must not be able to name finance fields, or it could reveal them through its effects. Budget alerts ("burn over 90%") need a computed spent value per record, which is an aggregate, not a field. They become a rule trigger on the budget endpoint later. Nothing of this is built now.

## Decision

Sections 1 to 10, in four pull requests:

1. This ADR.
2. Server, part one:
   - migration 0038: the `rates` table and the `money_cursor` row;
   - the `finance` ability and the finance field flag in `compileAccess`;
   - `money.model` and its checks;
   - the rates API and `coreline rates`;
   - the cost follower;
   - currency rounding;
   - shared `money.ts`;
   - tests that a finance field or a rate never appears for others on any path, CSV export included.
3. Server, part two: the budget endpoint, `coreline budget`, the starter setup, and the 100k-log measurement.
4. Web: money cells and footers, the admin switches, the rate editor and the budget view.

## Consequences

- Cost behaves as an ordinary money field everywhere, with no per-read cost. Rate changes cost a background recompute. For example, 50,000 logs in batches of 500 is 100 transactions and 50,000 journal events. That is rare and visible in the rate editor. It is measured with the 100k bench in PR 3.
- Each new time log writes a second event, the server's cost update. Time logs are few, hundreds a day per studio.
- A cost lags its log by the follower's delay, normally under a second. The UI shows it as pending.
- Finance rights are studio-wide in v1. Per-project finance, currency conversion, project-specific bill rates (Harvest), and invoices are later decisions.
- Every path that strips hidden fields now also strips finance fields. A new path stays safe as long as it uses `access.schema`, which is the existing rule for hidden fields.

## Amendment (2026-12-23): budget report, starter setup, measurement (PR 3)

- **Budget report.** `GET /api/money/budget` answers `configured: false` with a `reason`, not an error, when there is no money model or the model names a type or field the reader may not see, so the budget view can draw that state. A project the reader may not see is a 404. The per-type tables list the records of each budgeted type (other than the project) that the reader may see and that have a budget in the project or a spend through the type's path; a spend through a record hidden from the reader stays in the project's total but is not a row. Records with a budget come first, most over budget first; records without one follow, by spend. `unrated` counts logs without a cost, which includes logs not costed yet; `pending` (the follower's queue) tells them apart. The response also carries `currency` and `decimals` for display.
- **Starter setup.** The starter schema (`templates/production-schema.json`) has `time_log.cost` (finance, read-only, USD, filterable) and a `budget` money field (finance, filterable) on projects, **shots and assets**; `templates/roles.json` has a `finance` role with the ability and view rights on projects, time logs, tasks, shots, assets, people, departments and steps (it adds to a person's other roles). `STARTER_MONEY_MODEL` budgets all three types (`project`, `task.entity:shot`, `task.entity:asset`) with `rateFrom: ["person", "person.department"]`. Shot and asset budgets are added beyond section 7 so the budget view has per-shot and per-asset tables on a new server.
- **CLI.** `coreline budget PROJECT [--type TYPE]`; every command already prints JSON, so there is no `--json`.
- **Measured** (`docs/benchmarks/2026-12-23-money.md`, 100k logs in a project, 125k in all): budget report 98 ms p95; costing about 17,500 logs a second (125k in 7 s, a retroactive department rate over 12k logs in 0.7 s); a new log's cost 4 ms after the follower runs; summary column, footer and group footers 1 to 55 ms. All within the budgets of `docs/ARCHITECTURE.md`.

## Amendment (2026-12-24): the web part (PR 4)

- **Who gets money screens.** `/api/ui-settings` carries `money.finance` (true or false, not a stored setting). The client offers rates and the budget view only on it; the server's 403 stays the guard. Pages that refuse ("for finance holders") read the setting from the server, not the stored copy, so a refusal is confirmed (`docs/ui-states.md`, rule 1). Finance fields need nothing on the client: they are not in the reader's schema, so grids, record pages, cards, filters and exports never draw an empty shell for them.
- **Money cells** (`ui/fields.js`, `lib/money.js`): currency by the reader's locale (as before), tabular figures, right-aligned. A read-only amount (the server writes it) is marked as calculated on hover. A read-only amount with no value is pending (a spinner) while its record changed less than 15 s ago by the server's `updated_at`, then an em dash meaning "no rate on this date, or costing is off". The cost follower's write arrives as an ordinary delta and replaces the spinner. Column summaries and group footers are the server's exact `numeric` sums, so the client adds no amounts itself.
- **Admin.** The field dialog has the finance and read-only switches and says a currency change relabels amounts. The role editor has the Finance ability and warns under a rule whose row condition uses a finance field (links, search fields and related conditions are followed): such a rule grants nothing to people without the ability (`compileAccess`).
- **Rates** (Admin → Rates, `components/admin-rates.js`): one list per type the model's `rateFrom` paths reach, in fallback order, each record with its current rate, bill rate, a rate set ahead, and its history (delete one entry, the previous rate holds again). Setting a rate takes a date, an amount (at most four decimals), hour or day, an optional bill rate and a note. After a change the follower's progress (`GET /api/money/status`, every 1.5 s) stays on screen until it is done, off, or failed. Finance holders who are not administrators get this section alone, from the user menu. A studio-wide default rate is not a separate concept: a fallback path in `rateFrom` (for example a department) is the default. Up to 500 records per type are listed; more go through the CLI.
- **Budget view** (`/projects/:id/budget`, `components/ct-budget.js`; "budget" is now a reserved type key): cards for budget, spent (with hours and logs), remaining or "over budget" with the overrun, and burn with a bar; notices for logs without a cost (with a link to the grid filtered to them) and logs still waiting for the follower; the cumulative weekly cost against a dashed budget line (the overview's line chart conventions, an accessible table behind it); a table per budgeted type, over-budget rows marked, cards on a phone. A Budget tab in the project bar for finance holders when the model has budgets.
- **Realtime.** The budget view watches the time log type and the budget fields along the model's paths (`aggregates_stale`) and reads the report again at most every 3 s, keeping the last figures on screen. A retroactive rate can recompute thousands of logs, one event each; one read of the report (98 ms p95 at 100k logs) covers them all, so a faster re-read would only add load.
- **Fixed on the server:** the rates request schema coerced a `null` bill rate to 0 (an `anyOf` with the number branch first); amounts now use a type list.
