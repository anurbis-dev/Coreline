# ADR-0023: Notifications

- Status: accepted
- Date: 2026-10-28

## Context

People need to know when work reaches them: a task is assigned, a version they made is reviewed, a note is addressed to them or mentions them, something they care about changes. ShotGrid's notification settings are a fixed list of checkboxes and its inbox is slow. Cuetrack already has the journal (every change, in order) and permission checks on every read path, so notifications can be derived from the journal instead of being written by each feature.

## Decision

- **Rules are data, set by administrators** (`notification_rules`). Three kinds cover the needs without hardcoding entity types:
  - `link_added`: people newly added to a link field are told (task assignees, note recipients);
  - `mention`: users named as `@login` in a text field are told (new mentions only);
  - `watch_field`: when a field changes, the people in the record's `notify` link fields are told; optional `values` limit it to some new values ("status became Pending review").
  People are person records linked to user accounts (the existing `users.person` link). Rules are checked against the schema when saved and journaled as `_notification_rule` events. `templates/notification-rules.json` holds defaults for the starter schema.
- **Follows** (`follows`): anyone may follow a record they can see and hears about every later change to it (create, update, delete). The follow keeps the journal position it started at, so a late notifier never announces older changes.
- **Mutes**: each user may mute rules, and `follow`, for themselves (`notification_mutes`). Follows and mutes are journaled (`_follow`, `_notification_mutes`); read marks are not (personal reading state, like sessions).
- **The notifier follows the journal.** It runs in every server process, woken by the journal's `NOTIFY` and a 30 s timer. A batch locks the single cursor row (`FOR UPDATE SKIP LOCKED`), reads committed events after it, writes notifications, and moves the cursor in one transaction: exactly once, with several processes. Notifications start from the journal position at migration time; history is not announced.
- **Rules for who is told:**
  - never the person who made the change;
  - only users who may see the record, and the field the rule is about, when the notification is written;
  - a follower is not told about an update that only touched fields hidden from them.
  One notification per user and event (`UNIQUE (user_id, seq)`) carries every reason (rule keys and `follow`).
- **Reading.** Notifications point at the journal event, so changes are not copied. The list is checked again when read: records the reader can no longer see are left out, changes are stripped to visible fields (the activity feed rules, ADR-0021).
- **Realtime.** The notifier and "mark read" send `NOTIFY notifications` with the user ids; the realtime hub pushes `{ t: "notifications", unread }` to those users' sockets. `hello` carries the unread count.
- **API:** `GET /api/notifications`, `GET /api/notifications/unread`, `POST /api/notifications/read`, `GET /api/notification-rules`, `PUT|DELETE /api/notification-rules/:key` (admin), `PUT /api/me/notification-mutes`, `GET /api/follows`, `PUT|DELETE /api/follows/:type/:id`. CLI: `cuetrack notifications ...`, `cuetrack follow`, `cuetrack follows`.

## Consequences

- New features get notifications by configuration, not code: any entity type and field can be used by a rule.
- Not yet: email or chat delivery (a worker can read the same table later), digests, rules over link paths ("notes on my tasks": `notify` taking a path such as `about:task.assignees`), group recipients. Each fits this design as an addition.
- The notifier checks permissions per recipient, which costs one compiled access (cached) and one query per type per batch; fine for studio sizes, to be measured if a single change reaches thousands of people.
