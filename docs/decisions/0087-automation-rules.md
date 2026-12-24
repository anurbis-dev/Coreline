# ADR-0087: Built-in automation rules

- Status: accepted
- Date: 2026-12-23

## Context

The owner decided (2026-12-23) that built-in automation comes before webhooks. In their words: "change a field by a condition on the state of other fields, on its own entity and on other entities". Typical rules in a studio:

- a shot becomes Final when all its tasks are Final or Omitted;
- a shot goes In progress when any of its tasks is In progress;
- when a shot is Omitted, all its tasks are Omitted;
- when a version is submitted for review, its task goes to Pending review;
- a task's due date follows its shot's delivery date (copy a field down);
- when a task becomes Final, the date it happened is stamped.

What exists today:

- **Status rollups (ADR-0058).** A status field may carry `settings.rollup`: a read-time suggestion ("3/5 final") and, opt-in with `auto: true`, a follower of the journal that writes the parent's status after its children change. The follower runs after commit, in its own transactions, as the server (actor null). That is one hard-coded rule shape (parent status from children status), with no condition on other fields, no action on children, and a second transaction: the user's Undo does not take the parent back, and for a moment readers see the child changed and the parent not yet.
- **Code-level invariants in the write path:** the Trash cascade (ADR-0076), dependency cycles and link terms (ADR-0058, ADR-0075), milestone alignment (ADR-0075), the review note mirror (ADR-0042), task templates applied on create (ADR-0058), and the Gantt's planned shifts (ADR-0071). They keep the data model consistent; they are not studio configuration.
- **The single write path** `applyBatch` (ADR-0007): one transaction, events appended last, journal transactions undone with `POST /api/undo` (ADR-0017). Events already carry `source` (ADR-0079), so derived changes can be told apart.
- **The filter language (ADR-0006)** reaches up single links (`entity:shot.status`) but has no way to say "all / any / how many of the records linking here". Query fields (ADR-0070) compute such aggregates per reader, but each needs a field defined first.

How other tools do it, and what to keep:

- **Jira Automation:** trigger (field value changed, issue created, ...), conditions (JQL, "related issues"), actions (edit issue, edit parent / sub-tasks / linked issues), smart values for copying. Rules run asynchronously after the change, with an audit log per rule. Loops are cut by a rule not reacting to rule changes unless opted in, and by a service limit. Good: the trigger / condition / action shape, branches over related records, the audit log. Weak: asynchronous runs are invisible to Undo and race with the next user edit.
- **Asana rules:** trigger + condition + action per project, simple and readable. Good: plain language in the UI. Weak: no aggregates over related records.
- **Airtable automations:** trigger "when record matches conditions" / "when record updated" (optionally only for listed fields), actions "update record(s)". Good: "only when these fields change" keeps rules cheap and predictable.
- **ShotGrid:** status cascades are code in the event daemon (Python), or "pipeline toolkit" hooks. Good: the cascade semantics studios know (task → shot → sequence). Weak: code, run out of process, no undo, no audit.

Constraints: rule 1 (rules are data, no entity type in code), rule 2 (every change journaled in the same transaction), rule 3 (no field a reader may not see in any response, event or cache), rule 4 (one filter language, SQL and JavaScript agreeing), rule 5 (deltas), rule 6 (write latency budget).

## Options considered

1. **Asynchronous rules following the journal** (like ADR-0058's rollup follower, Jira, a webhook consumer).
   - The user's write stays as fast as today.
   - Rule changes are a second transaction by the server: one Undo does not take them back, readers briefly see half the change, and a rule racing the next user edit needs conflict retries. Errors are only in a log the user never sees.
2. **Rules inside the triggering write transaction.**
   - The user change and everything rules make of it commit together, are one journal transaction, and are undone together.
   - Conditions see exactly the state being committed, including other changes of the same batch (a bulk edit of 40 tasks evaluates its shot once, after all 40).
   - Cost: rule evaluation is added to write latency, and a slow rule slows every write of its type. This is bounded by the trigger filter (only rules whose trigger matches run any SQL), one statement per rule and round (not per record), and the limits below; measured in the engine PR against the budget below.
3. **Code hooks (scripts) run by the server.** Most flexible, but it breaks rule 1 for studios, needs a sandbox, and cannot be checked or tested from the admin panel. Skipped (ShotGrid's daemon is what the parity plan rethinks, not copies).

## Decision

Option 2: rules are metadata, run by the server inside the transaction of the change that triggers them, with the guards below. Webhooks (later) follow the journal asynchronously; they are a different need (reaching outside), not a second way to write data.

### A rule (schema is data)

Rules live in the metadata table `automation_rules` (migration 0037), edited in Admin → Automation and with `coreline automation`, never in code. A rule has a stable `key` (`KEY_RE`, unique, never reused while the rule exists, retired rules included), a display `name`, an optional `description`, the entity type it is about (its **subject** type), `enabled`, a `position` (run order) and a definition:

```json
{
  "key": "shot_final_when_tasks_final",
  "name": "Shot is Final when all its tasks are",
  "type": "shot",
  "projects": null,
  "triggers": [
    { "on": "related", "via": "task.entity", "fields": ["status"] }
  ],
  "condition": { "and": [
    { "field": "status", "op": "is_not", "value": "fin" },
    { "related": "task.entity", "match": "all", "where": { "field": "status", "op": "in", "value": ["fin", "omt"] } }
  ] },
  "actions": [
    { "target": "self", "set": { "status": "fin" } }
  ]
}
```

**Triggers** (the rule is considered when any trigger matches a change in the transaction):

- `{ "on": "create" }`: a record of the subject type was created.
- `{ "on": "update", "fields"?: [keys] }`: a record of the subject type changed; with `fields`, only when one of them changed (Airtable's "only when these fields change"). A restore counts as an update of every field.
- `{ "on": "related", "via": "<type>.<link>", "fields"?: [keys] }`: a record of `<type>` whose `<link>` points at the subject was created, deleted, restored, linked or unlinked (both the old and the new target are subjects), or had one of `fields` changed (any field without `fields`). `<link>` is a single or multi link of `<type>` that can point at the subject type. This is how "a task changed, look at its shot" is said: the rule is written from the shot's side, so its condition and actions read naturally ("all its tasks", "this shot").

**Condition:** a filter on the subject type in the one filter language (ADR-0006), with every feature a saved view has (paths up links, relative dates counted at run time in UTC, `{ "me": true }` as the acting user's person), plus a new node for related records:

```json
{ "related": "task.entity", "match": "any" | "all" | "none", "where"?: <filter on task> }
{ "related": "task.entity", "count": { "op": "gte", "value": 3 }, "where"?: <filter on task> }
```

- `match: "any"`: at least one related record matches `where`; `"none"`: no related record does; `"all"`: there is at least one related record and every one matches. A shot with no tasks is not "all tasks Final" (ADR-0058's rollups count the same way; vacuous truth would make every empty shot Final).
- `count` compares the number of related records matching `where` with `is`, `is_not`, `gt`, `gte`, `lt`, `lte`.
- Related means live (not deleted) records of the type whose link points at the record, for a multi link: whose list holds it.
- `where` may use paths and nested `related` nodes up to a depth of 3.
- It is part of `packages/shared` (types, validator, JavaScript evaluator with a lookup for related records) and of the server's SQL compiler (`EXISTS` / `NOT EXISTS` / a counted subquery on the link, the same SQL shape as query fields, served by the link's index), and both pass the same new shared cases (rule 4).
- **Where it is accepted:** the validator takes it only when its caller allows it (`ValidationContext.related`). In this decision only automation conditions and action targets allow it. Saved views, realtime subscriptions and role rules still refuse it: a view with it would need realtime to re-evaluate a parent on every child change and a reader-specific related set (that is what query fields already do, ADR-0070); a later ADR can open it for views.
- Query fields may be named in conditions; they are computed as for a reader with no row conditions (see Permissions).

**Actions** (at most 10 per rule), applied in order to every subject that matches:

- `target`:
  - `"self"`: the subject;
  - `{ "link": "<path>" }`: the record reached through single links, up to 3 hops (`"entity:shot"`, `"entity:shot.sequence"`); nothing when a link is empty;
  - `{ "related": "<type>.<link>", "where"?: <filter> }`: the subject's related records of that type, optionally filtered ("all tasks of the shot that are not Final").
- `set`: `{ field: value }`. A value is
  - a literal, checked against the target field when the rule is saved (a status key must be one of the list's statuses, a link must name a live record);
  - a dynamic value as for field defaults (ADR-0030): `{ "today": true }`, `{ "now": true }`, `{ "me": true }` (the acting user's person; on a write with no user, or by a user with no person, the field is left as it is rather than cleared);
  - a copy from the subject, `{ "copy": "<path on the subject>" }`, optionally shifted, `{ "copy": "start", "add": 5 }` (numbers, durations; days on dates), with the field types matching (checked on save); a query field (ADR-0070) cannot be copied, since it is computed when read and the stored record a rule reads does not hold it; a finance field (ADR-0088), or a path through one, is copied only into a finance field, since anywhere else people without the finance ability would read its value (rules are written by administrators, who hold that ability; a field made a finance field later turns such a rule broken); likewise a rule whose condition, target filter or target path reads a finance field may write only finance fields, since which records it changes would tell their amounts;
  - `null` to clear.
- `compute`: the write path's own computed changes (ADR-0017, ADR-0043): `{ "add": n }`, `{ "append": [...] }`, `{ "remove": [...] }`.
- A target field may not be built in (`id`, `created_at`, `updated_at`), `project` (a rule never moves records between projects), a query field, a file / image field, or a read-only field (`settings.readOnly`, ADR-0088: the server's own follower writes it, such as a time log's cost, and would overwrite the rule's value; rules run as the system, which the read-only check does not stop).

A rule may also be limited to `projects` (a list of project ids; null means every project): it runs only for subjects in those projects. Studio-wide types run everywhere.

Saving a rule validates it against the schema: types, links, fields, operators and values, with errors pointing into the definition (`/actions/0/set/status`). Rules that a later schema change broke (a field retired or retyped) are not blocked from being broken: such a rule is marked **broken** with the reason when the schema loads, never runs, and shows as broken in the admin list and `coreline automation list`. Making schema changes wait on rules would make every schema edit check every rule, and rules are cheap to fix or disable.

### Running: inside the write transaction

`applyBatch` runs rules after the batch's own operations and its extensions (template tasks), before the journal is appended:

1. **Changes of round 0** are the batch's own results (record before and after, changed fields).
2. **Matching triggers** is done in memory: rules are compiled when the schema loads (`LoadedSchema.automation`, indexed by subject type and by `via` type), so a write whose types no rule watches pays nothing: no query, no allocation beyond a map lookup.
3. **Triggered rules, in order** (`position`, then id). The round's subjects are locked first, one statement per subject type (`SELECT ... FOR NO KEY UPDATE`, in type then id order, which also makes concurrent writers of children take turns on the parent, see Concurrency). Then the conditions of **all** the round's rules are read in **one statement per subject type**: each rule's condition is a column restricted to its own subjects, in SQL, inside the transaction, so it sees the batch's uncommitted changes. After a rule writes, the conditions of the rules after it are read again, so each rule sees the writes of the rules before it, exactly as if they ran one by one; the subjects of one rule are evaluated together. (Measured: one lock and one condition statement per rule cost about 1.1 ms a rule, +48 ms at 50 rules, over the budget; reading them together costs about 0.2 ms a rule.)
4. **Actions** of matching subjects are turned into ordinary write operations (`update` without version, last write wins, as bulk edits do) and run through `applyOpsIn` without an `Access` (see Permissions), inside a savepoint per rule. Every value goes through the same validation as any write (choices, required, unique, project field switches, dependency cycles). Unchanged values write nothing.
5. **The changes rules made** are round 1; rules triggered by them run, and so on.

**Loop and cascade safety:**

- **A rule acts at most once per subject per transaction.** It may be evaluated again in a later round (its aggregate may have changed), but once it has written for a subject it does not write for that subject again. With a finite number of rules and subjects (actions only update, never create), every cascade ends.
- **At most 8 rounds.** A rule that would still fire in round 9 does not; the run log records "cascade deeper than 8 rounds" for it. This is a backstop: real chains are 2–3 deep (task → shot → sequence).
- **At most 20,000 rule-written operations per transaction** (the Trash cascade's limit, ADR-0076), and 5,000 targets per action; beyond, the rule's savepoint is rolled back and the error logged.
- **Deterministic order:** rules by `position` then id, subjects by id, actions in their order, targets by id. Two rules setting the same field in one round: the later rule wins, and both writes are in the journal.
- Rules react to changes other rules made (needed for chains); a rule never reacts to its own writes on the same subject (the "acts once" guard).

**A rule that fails** (a value refused by validation, a target over the limit, a cycle) is rolled back to its savepoint; the user's change and the other rules' changes still commit. The failure is in the rule's run log, and an administrator's write answer lists it (`automation.failed`). A misconfigured rule must not stop artists' work, and an error visible in the admin panel is better than a refused save the artist cannot fix. Errors that are not refusals (a lost connection, a bug) fail the whole write as today.

**Writes that run no rules:** dry runs that collect refusals (ADR-0085), which check the user's own operations only; schema, settings and pipeline changes (not record writes). Imports, bulk edits, template application, Gantt moves, the rollup follower and the CLI all go through `applyBatch` and run rules. Undo and redo run them as a settle pass after restoring the journaled state (see Undo).

### Journal, attribution and Undo

- Every change a rule makes is an ordinary event in the **same journal transaction** (`tx_seq`) as the triggering change: appended in the same `EventBuffer`, so commit order stays `seq` order (ADR-0007).
- **Attribution:** the event's `actor_id` is the user who made the triggering change (null for system writes), `source` is `automation`, and the new nullable column `events.rule_id` (migration 0037; nullable without a default, so no table rewrite) names the rule. The journal, the activity feed and field history show "by rule *name*, on behalf of Ann" to administrators and "by automation, on behalf of Ann" to others (rule names are configuration and may mention fields a reader cannot see).
- **Undo** of the transaction reverts the user's changes and the rules' changes together (it is one journal transaction). The author check (author or administrator) holds since rule events carry the author's id. Fields that only rules changed in that transaction are reverted without the user's permission checks (they go back to their exact earlier values, which the user's action caused; this grants no new power), and their undo events keep `source = automation` and the `rule_id`, so a redo treats them the same way. Fields the user changed are reverted with their permissions as today. Conflicts (a field changed again since) are reported as today, except that a conflict on a change only a rule made is named only to an administrator: rules run as the system, so the field or record may be one the user cannot see; for anyone else that change is left as it is and the rest is undone.
- **Settle pass (amended, PR 6).** Undo first restores the exact recorded state as above, then, in the same transaction, runs the rules whose triggers match what it changed, on the subjects it touched, exactly as after any write (the same rounds, limits, locks, run log and refusal handling: a refused rule is rolled back to its savepoint and listed in `automation.failed`, details for administrators only). Settle writes are attributed like any rule write (`source = automation`, `rule_id`, actor = the person undoing) and are events of the undo's journal transaction, so a redo (undo of the undo) takes them back with the rest, as the system, like any change only a rule made. Dates are counted in the zone the undo names (`timeZone`, as for a batch; the web client and the CLI send the local zone).
  - *No ping-pong.* **The rules that wrote a field in the undone transaction do not see the undo's revert of that field** in the settle pass: all of them (not only the last one the revert is journaled as), whether the field is reverted as the system (only rules changed it) or with the user's (the user changed it too). The hiding is per rule and field: the same rule still sees the undo's other fields change, and other rules see this one (a shot reverted by its rollup rule still settles its sequence). Without this a rule would answer the undo of its own write by writing it again ("keep n6 at 1 whenever it changes": the user sets 3, the rule pins 1, the undo puts back the earlier value and the rule would pin it again). Within the pass, a rule still acts at most once per subject. What the rule's other triggers see is not hidden: when the undo reverts the user's change that triggered the rule, the rule is evaluated again on the current state, like after any change of that field. That is the point for rollups (the condition reads every task as it is now, so the shot gets the value its tasks support, also when the same rule wrote it in the undone transaction and someone else changed a sibling since). It also means a rule with no condition reacts to the undo as to any change: one that counts label changes counts the undo, one that stamps a date stamps it again. Write such rules with a condition when an undo should not count.
  - *Rejected:* skipping every write by a rule to a record that rule changed in the undone transaction (the first version of this PR); hiding a whole reverted record from its rules rather than each field (a rule would miss a field it did not write but watches). It stopped the counter case but also stopped the case this amendment exists for: Ann sets t0 in progress and the rollup's "in progress" rule writes the shot; Bob sets t1 to Review; Ann undoes. The shot goes back to Final (its value before Ann's change) and the same "in progress" rule, the one that holds now because of Bob's task, could not write it. Comparing the value with the rule's earlier write fails the same case.
  - *Why settle instead of a pure restore.* Undo used to run no rules (to keep "restore an exact state"). Then when two people changed two tasks of one shot and the first undid, the shot kept a value its tasks no longer supported until the next change of one of them (the rollup follower, which read undo events too, recomputed). The exact restore still comes first and is still exact for what no rule watches; what the settle pass adds is itself journaled, so redo stays consistent, and the cost is the same trigger lookup and condition read as a normal write (measured below).
  - *A person's later edit is kept.* A field the undo leaves because it was changed again since (a conflict, reported as before) is not written by the settle pass either when its latest journaled change was a person's (a user as actor, not `source = automation`; writes by the server with no actor, such as the rollup and cost followers, are settled like a rule's): the undo promised to leave it, and a rule re-firing on the reverted trigger must not overwrite that edit behind the user's back ("mark the shot when a task's due date changes", an administrator then edits the mark, the artist undoes her date). When its latest change was a rule's, it is settled like any field: that is how a rollup a later write already moved gets the value its tasks support now. One query on the journal, only when there are conflicts.
  - *What it does not do.* Records the undo did not touch are not re-evaluated unless a trigger reaches them through what it changed. Which fields count as "changed again since", and by whom, is read before the undo's transaction, as Undo reads current values today: a person's edit committed in that moment is not seen (by the undo's reverts either, as before).

### Permissions

- **Rules run as the system:** their writes are not limited by the acting user's role. A rule exists to keep data consistent for everyone ("the shot is Final when its tasks are"), and an artist who may set their task Final but not the shot's status must still get the shot updated. Running rules with the user's rights would make the result depend on who clicked, which is the opposite of a rule. Conditions and aggregates also see every record, for the same reason (the written value is shared), like ADR-0058's rollup automation.
- **So only administrators create, edit, enable, order, test and read rules** and their run logs (all routes and CLI commands answer 403 to others). A rule is a standing permission to write; giving it to non-administrators would let anyone widen their own rights.
- **No leaks (rule 3):**
  - The write answer returns the user's own records as they are after the rules ran (so the next edit has the right version), stripped to the fields the user may see, as today. Records only rules changed are not returned; clients learn about them through realtime.
  - Rule events go through the realtime hub like any event: each reader gets deltas only for records and fields they may see.
  - `automation.failed` details (rule names, fields, messages) are in the answer for administrators only; others get only a count.
  - Rule events carry no data a normal event of the same change would not.

### Concurrency

- Subjects are locked before their condition is evaluated. In PostgreSQL's READ COMMITTED each statement sees what was committed before it started, so two transactions setting the last two tasks of a shot Final at the same time take turns on the shot's row lock, and the second evaluates "all tasks Final" after the first committed: the shot becomes Final. Without the lock both would see the other's task as not Final (write skew) and the shot would stay as it was.
- Locks are taken in a fixed order (rule order, then subject id), but two transactions walking the same records from different ends (a task edit locking task then shot; a shot edit whose rule locks the shot then its tasks) can still deadlock. PostgreSQL detects it within `deadlock_timeout` (1 s) and aborts one; the server retries such a write once from the start when its batch has no callbacks that cannot run twice (plain batches, bulk edits, undo, imports), else answers 409 so the client offers "try again".

### Existing cascades and rollups

- **Rollup suggestions (ADR-0058)** stay: a read-time, per-reader summary is a different thing from a stored value.
- **Rollup automation (`settings.rollup.auto`)** is superseded by rules. It keeps working for servers that use it (the follower stays), but new configurations use rules. The field dialog's "write automatically" checkbox is replaced by "Create automation rules from this rollup", which writes the equivalent rules (one per rollup rule, each with the negated conditions of the rules before it, and one for `else`, all triggered by `related` changes of the rollup's `field` and links) and switches `auto` off, in one transaction; `coreline automation from-rollup TYPE FIELD` does the same. The follower is removed in a later release once no server uses `auto`.
- **The conversion as built (PR 5, `apps/server/src/automation/from-rollup.ts`):**
  - *Equivalence.* ADR-0058's rollup: no linked records, no suggestion; else the first step that holds (`all`: every linked value in the list, an empty value is in no list; `any`: at least one is), else `else`. Rule *i* is `and [ not step₀ … not stepᵢ₋₁, stepᵢ, field is_not thenᵢ ]` with `stepᵢ` a `related` node (`match: all | any`, `where: { field, op: in, value }`); the `else` rule is `and [ not every step, related any (a linked record exists), field is_not else ]`. The conditions exclude each other, so at most one rule writes for a record and their order does not matter. The `is_not` guard is the follower's "write only where it differs": a rule with nothing to do neither writes nor counts as having acted. Each rule's only action sets the field on `self`; its trigger is `related` via the rollup's link with `fields: [the rollup's field]` (create, delete, restore, relink, or that field changed: what the follower reacted to). A test checks every mix of up to 4 linked values (5 statuses and empty) on three current values, for rollups with and without `else`, against `suggest()`.
  - *Keys and names.* `<type>_<field>_rollup` (shortened to 32 characters) with `_1`, `_2`, … and `_else`; names and descriptions kept within the API's limits (200 and 2000 characters; a step's values listed up to six, then "and N more"), so a made rule can be saved back from the editor; names "Status from Tasks: Final" and a description saying what the rule does and where it came from. A deleted rule's key stays taken, so a second conversion after the first rules were deleted takes `_v2` … `_v9`. **Live rules of an earlier conversion refuse the conversion** (409, naming them): converting twice would write every value twice. Those are told by the stored rule, not by the key alone (a converter key, on the field's type, setting the field on its own record), since another field can share the key base (underscores, or long keys cut to the same 32 characters); its rules only take keys, and the next variant is used. Rules are created enabled, at the end of the order.
  - *What it touches.* Works for a rollup with or without `auto` (an administrator may want rules from a suggestion-only rollup); `auto` is switched off only when it was on, with a `_schema` event for the field, in the same transaction as the rules' `_automation` events (the transaction holds `meta_version`, as every rule change does). The rollup itself stays: its column suggestion is unchanged. `dryRun` returns the rules it would make and writes nothing.
  - *No data migration.* Servers that use `auto` keep it until an administrator converts: the result differs on purpose (the acting user instead of the server as actor, the user's transaction, rules an administrator may then edit), so it is a choice per field, not a release step. The follower logs once per process and field that it is superseded and names the command. Turning `auto` off writes nothing by itself, as turning it on did not: records follow on their linked records' next change, now through the rules (a change the follower had not yet reached at that moment, at most one poll, waits for the next one too).
  - *Differences from the follower, accepted:* the actor is the user who changed the linked record (the follower wrote as the server); a refused value (the field switched off in the record's project) is a run log error instead of a server log line; the parent changes in the same transaction and one Undo takes both back. Undo settles the parent too (see Undo, settle pass): when two people change two tasks of one shot and the first undoes, the undo's own transaction sets the shot from both tasks' current statuses, as the follower did after the undo. (Until PR 6 Undo ran no rules and the shot kept a stale value until the next task change.)
  - *Field dialog.* The "write automatically" checkbox is gone; the form keeps the stored `auto` (the API still takes it, for existing configurations and imports). "Create automation rules from this rollup" converts the rollup as saved (unsaved edits to it are refused with "save the field first"), shows "Creating automation rules…", then the count with a link to Admin → Automation; rules of an earlier conversion are said as such with the same link. The generated rules open in the rule editor as a form with their condition as a sentence.
  - *API and CLI.* `POST /api/automation/from-rollup { type, field, dryRun? }` (administrators; 201 with `{ rules, wasAuto, dryRun }`, 200 on a dry run), `coreline automation from-rollup TYPE FIELD [--dry-run]`.
  - *Measured* (`automation-bench.test.ts`, the second case; one-task status writes over 50 shots of 10 tasks, statuses cycling so some shots change): no rules p50 3.3 ms, p95 5.1–5.3 ms; the 4 rules of a converted 3-step rollup p50 6.4–6.6 ms, p95 10.4–11.3 ms, so +3.1–3.3 ms for the work the follower did in a second transaction (within the +10 ms budget for 10 rules).
- **Code-level invariants stay in code:** the Trash cascade, dependency checks, link terms, milestone alignment, the review note mirror and template tasks are not studio policy; turning them into editable rules would let a studio break the data model. Rules run after them and see their results. A rule does not change a note mirrored from a review (ADR-0042): the mirror locks the review before the records, and a rule writes once the records are locked, so taking the review then could deadlock; such an action is refused and logged like any other refusal.

### Admin panel

Admin → Automation (desktop first; on a phone the list and the editor stack in one column and stay usable):

- **Rules list:** name, subject type, a one-line summary ("When a task's status changes → if all tasks are Final or Omitted → set status to Final"), enabled switch, broken / error badges with the count of errors in the last 24 hours, "move up / down" buttons for order (a drag handle can come later; the buttons work by keyboard and touch alike).
- **Rule editor:** subject type; triggers (on create, on change of chosen fields, on change of related records via a link); the condition in the existing filter builder (`ct-filter-builder`) with a "Related records" group (link, any / all / none / count, nested filter); actions (target, fields with value / dynamic / copy editors); projects. Unsaved changes are kept until saved or discarded (closing an edited rule asks first). "Edit as JSON" shows the definition as the CLI and API take it; a rule with parts the form does not draw (list `append` / `remove`) opens as JSON, so nothing is dropped. The condition is shown as a sentence ("Status is none of Final, Omitted and All match · Tasks (Link): …").
- **"Test on a record":** pick a record of the subject type; the server runs the rule as if its triggers fired for it, with the whole cascade (other rules included), in a transaction it rolls back, and shows: whether the condition held, every change per record (field, before → after, which rule), and errors. It works on unsaved edits. Nothing is written, no event, no run log row.
- **Last runs:** per rule, the latest runs (time, subject, changes, actor, transaction with a link to the journal) and errors with their messages.
- Every state is designed (`docs/ui-states.md`): loading, empty ("No automation rules yet"), saving, saved, refused with the field pointed at, broken rule, test running and its result, list failed to load with retry. Every string through i18n.

### Run log

`automation_runs` (migration 0037): rule, transaction (`tx_seq`, null for an error in a rolled-back write), time, subject, round, outcome (`changed` or `error`), number of changes, acting user, message. Insert-only (no hot row shared by every writer; counters per rule would be). Evaluations whose condition did not hold write nothing. Rows older than 30 days are pruned by an hourly timer in the server, as expired uploads are. Errors of a write that is rolled back as a whole leave no row: the user's write failed and they saw why.

### Rule changes are journaled and invalidate caches

Creating, editing, enabling, disabling, ordering and deleting (soft: `deleted_at`, the key stays taken) a rule writes an `_automation` event (entity id = rule id, before and after) and moves `meta_version` (`bumpMetaVersion`, like pipeline saves: servers reload the schema with its compiled rules; clients do not drop views, since no entity type's shape changed). A write that loaded an older version gets `StaleSchemaError` and retries with the new rules, as for any metadata change.

### CLI (ADR-0012)

`coreline automation list | show KEY | create --file RULE.json | update KEY --file RULE.json | enable KEY | disable KEY | delete KEY | order KEY... | test KEY --id N [--file RULE.json] | runs KEY [--errors] | from-rollup TYPE FIELD`, all administrator-only, `--json` for scripts.

### API

- `GET /api/automation/rules`, `GET /api/automation/rules/:key`, `POST /api/automation/rules`, `PATCH /api/automation/rules/:key` (with `version`), `DELETE /api/automation/rules/:key`, `PUT /api/automation/order { keys }`;
- `POST /api/automation/test { rule: key | definition, id }`;
- `GET /api/automation/runs?rule=&outcome=&before=&limit=`.

### Performance budget

Added to `docs/ARCHITECTURE.md`:

| Metric | Budget |
|---|---|
| One-record write, no rule watching its type | no change (within noise of today) |
| One-record write, 10 triggered rules whose conditions do not hold | under +10 ms p50 |
| One-record write, 50 triggered rules whose conditions do not hold | under +40 ms p50 |
| A rule cascade writing 500 child records | under 500 ms |

**Measured** (`apps/server/src/automation/automation-bench.test.ts`, the test container, local PostgreSQL 16; 200 one-task writes after a warm-up, each changing the task's bid; rules on the shot triggered by its tasks' bids, with the condition "all tasks are Final" that does not hold; the cascade is a shot status copied to its 500 tasks):

| Case | p50 | p95 | Added p50 | Budget |
|---|---|---|---|---|
| No rule | 4.1–4.3 ms | 6.0–6.4 ms | – | – |
| 10 triggered rules | 7.6–8.0 ms | 10.2–10.4 ms | +3.5 ms | +10 ms |
| 50 triggered rules | 15.0–15.1 ms | 18.5–18.7 ms | +11 ms | +40 ms |
| Cascade writing 500 tasks | 32–37 ms (median) | | | 500 ms |

**Undo with the settle pass** (PR 6, same bench, second test): undoing a one-task status write, the write itself not timed, with no rules vs the 4 rules of a converted status rollup: p50 4.6–5.2 ms without rules, 5.7–8.1 ms with them (+1.1–3.0 ms, within the 10-rule budget); p95 6.2–6.8 ms vs 8.6–12.1 ms. These undos follow their write at once, so the rules find nothing to change (0 settle writes): the cost is the trigger lookup, the lock and the condition read.

A write whose types no rule watches runs no automation code beyond a set lookup. The first engine version (one lock and one condition statement per rule) measured +12 ms at 10 rules and +48 ms at 50, over budget; reading the conditions together fixed it.

### Delivery

Small PRs on `stage/p32-automation-<part>`:

1. this ADR and the status records;
2. the `related` node in the filter language (shared validator, evaluator, cases; SQL compiler);
3. migration 0037, rule metadata (validation, compile, journal), the engine in `applyBatch`, undo, API, CLI, measurements;
4. the admin panel (list, editor, test, runs);
5. rollups: "Create automation rules from this rollup" and `from-rollup` (done: see "Existing cascades and rollups");
6. Undo's settle pass (`stage/p32-undo-settle`, see Undo).

## Amendment 2026-12-24: formula values (ADR-0093, step 5)

A `set` value may be `{ "formula": "<expression>" }`: an expression in the formula language (ADR-0093) on the subject, checked on save (positioned errors under `formula` in each problem), evaluated in SQL on the subject inside the transaction just before the action writes, and written in the target field's form; today() is the writer's date. It may read stored fields, paths up single links, formula fields and query fields. See ADR-0093's step 5 amendment for the target types, finance and refusals. `copy` and `compute` are unchanged.

## Consequences

- One Undo takes back a change and everything rules made of it; readers never see half of it.
- Rules are data: exportable, journaled, testable from the admin panel without touching real records.
- Writes of watched types pay for their rules; the trigger filter and one statement per rule and round keep that proportional to the rules that can matter. Budgets are measured, and a studio with many heavy rules can see which rules run (run log).
- The filter language gains related-record aggregates; for now only automation accepts them. Opening them to views, with realtime, is a later decision.
- Not done in this decision: rules that create records (templates do that today), rules that run on a schedule ("every morning, flag overdue tasks"), conditions on the value before the change ("changed from X to Y"; the trigger's `fields` and the condition on the new value cover most cases), email or webhook actions (email is not wanted now; webhooks are their own stage), money fields (a separate later task).
