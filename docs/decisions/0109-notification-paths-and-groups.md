# ADR-0109: Notification recipients over link paths, and groups as recipients

- Status: accepted
- Date: 2026-12-28

## Context

Notification rules (ADR-0023) tell the people in a link field of the changed record: "status of my task changed" tells the task's `assignees`. Studios coming from ShotGrid also expect rules that reach people one or more links away, and a fixed team:

- "a note on my task": a note is created whose `about` is a task, and the task's assignees are told;
- "a version on a shot I work on": a version is created whose `entity` is a shot, and the assignees of the shot's tasks are told;
- "tell the Supervisors group when a version becomes Pending review".

ADR-0023 left both as additions ("`notify` taking a path", "group recipients"). Email delivery and digests stay out of scope (owner, 2026-12-23).

Constraints:
- **Schema is data (rule 1).** A path is made of field keys and type keys checked against the schema; nothing names `note` or `task` in code.
- **Permissions (rule 3).** A person is told only about a record they may read, and the notification never carries a field they cannot see.
- **One filter language (rule 4)** and the existing link machinery: hops should be the same link reads the rest of the server uses, not a second way to follow links.
- **Budgets (rule 6).** A reverse hop ("the tasks of this shot") can fan out. No cost may land on the write path, and the notifier's work per event must be bounded.

## Options considered

1. **A rule kind per need** ("note on my task", "version on my shot"). Simple to read, but every new need is code, and it names entity types. Rejected (rule 1).
2. **Recipient expressions as filters** ("people for whom a task exists with assignees contains me and …"). One language, but it inverts the question: the notifier would test every person against a filter per event. Costly and hard to read. Rejected.
3. **Recipient paths**: the `notify` entries of a rule become paths from the changed record to a link field holding people, written in the filter language's path syntax plus one reverse-hop form; each hop is a query compiled by the filter compiler. Groups are a separate list of group keys. Chosen.

## Decision

### Recipient paths

A `notify` entry is a path of `.`-separated segments, read from the rule's entity type:

- `field` or `field:type`: a forward hop through a link field (`entity` or `multi_entity`). The type hint keeps only links to that type, and is required in the middle of a path when the link can point at several types (the same rule as filter paths).
- `^field:type`: a reverse hop: the records of `type` whose link `field` points at the current record. The type is always written. This is the filter language's `related` node (`"<type>.<link>"`, ADR-0087) as a path segment.
- The **last segment** is a forward link field without a hint: the people. A person is a record linked to a user account (`users.person`); links to anything else are ignored when people are resolved.

Examples: on `note`, `about:task.assignees`; on `version`, `entity:shot.^entity:task.assignees`. A plain field key (`assignees`) is a path with no hops, so every existing rule keeps its meaning.

Rules:
- **Depth.** At most 3 hops before the last segment (`MAX_RECIPIENT_HOPS`, the same depth as nested `related` nodes).
- **No computed links.** Query and formula fields (ADR-0070, ADR-0093) are computed per reader; a path cannot use them, as filter paths cannot.
- **Forward hops may cross `multi_entity` links** (unlike filter paths, which compare one value): a hop yields a set of records.
- Parsing and checking live in `packages/shared/src/recipient-path.ts` (`parseRecipientPath`, `recipientPathOptions`), used by the server when a rule is saved and by the admin editor to build and label paths.

### A new rule kind, `created`

Paths alone cannot say "a note was created": `watch_field` fires on updates of one field. `created` fires when a record of the rule's type is created and tells the people at its paths and in its groups. It has no `field` and no `values` (the column becomes nullable). Its notifications go under the Inbox's "Following" filter, as `watch_field` does (ADR-0062).

`watch_field` and `created` take paths and groups; `link_added` and `mention` take neither (their recipients are the people added or named).

### Groups as recipients

`notification_rules.notify_groups text[]` holds group keys (stable, unlike names). A rule must name at least one path or group. Keys are checked against `groups` when the rule is saved. At send time each group expands to its current active members (`group_members`), so a person who joined yesterday is told today; a group deleted after the rule was saved is skipped. Client accounts can never be group members (ADR-0098), so a group never reaches the client site.

### Evaluation

- **Off the write path.** Everything happens in the notifier, which already follows the journal after commit (ADR-0023). A write pays nothing for paths or groups.
- **Hops reuse the query compiler.** A forward hop reads records by `{ field: "id", op: "in" }`, a reverse hop by `{ field: <link>, op: "in" | "contains_any", value: <refs> }`. Both go through `prepare` (`data/query.ts`): the shared filter validator and SQL compiler, the same column storage as every read. They read stored columns only (no query field values) and skip trashed records.
- **Batched by level.** Within a notifier batch (up to 1,000 events), all paths at the same depth with the same segment are one query (ids in chunks of 1,000; reverse hops paged by id).
- **Bounded.** A path reaches at most 2,000 records per hop for one event (`MAX_REACH`), and a reverse-hop query at most 20,000 rows per batch; past that the rest is dropped and the notifier logs the rule key. A studio of 500 people never needs more; a rule that does is a mistake to fix, not a load to carry.
- **Traversal is the studio's.** Hops read as the system: the rule is studio configuration written by an administrator, like the record's `notify` fields today.

### Who is told

The ADR-0023 checks still apply to every recipient, whatever the reason:
- never the person who made the change; only active users;
- the person may see the changed record now;
- for `watch_field`, the watched field; for a path, its **first** field on the changed record (the link that makes the record theirs: a person who cannot see a note's `about` is not told "a note on your task"). Intermediate records are not checked: the notification shows only the changed record, stripped to the reader's fields when read (ADR-0021);
- mutes: a person who muted the rule is not told for it.

One notification per person and event (`UNIQUE (user_id, seq)`): a person reached by two paths, a group and a follow gets one notification carrying every reason.

### Storage, API, CLI

- Migration 0049: `field` nullable, `kind` accepts `created`, `notify_groups text[] NOT NULL DEFAULT '{}'`, and a check that only `created` has no field. Additive; existing rows are unchanged.
- `PUT /api/notification-rules/:key` takes `notifyGroups` and path strings in `notify`; `field` is omitted for `created`. Rules are journaled as before (`_notification_rule`).
- `GET /api/notification-rules/:key/recipients?id=` (admin): who the rule would tell about that record of its type now, as if it had just been created or changed (the actor rule and `values` are not applied), after permissions and mutes, with the reasons and whether a path was cut. CLI: `coreline notifications rule-recipients KEY RECORD_ID`.
- Starter template: `note_on_my_task` (`created` on `note`, `about:task.assignees`). The template applies only on a new server's first start, so existing servers are unchanged; they can import the rule (`coreline notifications import-rules`).

## Consequences

- "Notes on my tasks", "versions on my shots", "tell the leads group" are configuration. New entity types get them without code.
- The notifier does at most a few more queries per batch per distinct path segment; the write path is unchanged. Measured (300 users, 100 shots with 5 tasks each, a burst of 1,000 new versions, the notifier after commit): following `entity:shot.^entity:task.assignees` for the whole batch takes 30–40 ms; the batch writes 5,000 notifications in 760–950 ms, most of it the per-recipient permission check that ADR-0023 already does (a direct `link_added` rule writing 1,000 notifications: 130–170 ms; no rules: 7 ms). That check now reads ids only through the reader's compiled row condition (`prepare`) instead of whole records with query field values, which took about 15% off.
- The `created` kind cannot be narrowed yet ("versions created with status Pending review"); a `where` filter on the rule is the natural addition, evaluated with the shared evaluator on the created record.
- Paths read the current records when the notifier runs, not the state at the event: a note whose task changed in the same second may tell the new task's people. ADR-0023's `watch_field` already behaves this way.
