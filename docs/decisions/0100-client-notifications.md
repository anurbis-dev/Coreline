# ADR-0100: Client notifications

- Status: accepted
- Date: 2026-12-25

## Context

The owner (2026-12-25): "Добавляя новую версию в плейлист клиент получает уведомление". When the studio adds versions to a playlist a client sees, the client is told. The same applies when the studio replies in the client's thread. Email is still deferred (ADR-0098), so this is in-app: a list with an unread badge in the client site header. It is live over the client channel (ADR-0098 slice 5) and kept, so a client who was away sees it at the next sign-in. Adding ten versions makes one notice, not ten.

Sharing is a field on the playlist ("Show on client site", ADR-0098 amendment of 2026-12-25; `client_shares` was dropped by migration 0045), and nothing here depends on how a share is stored: ticking the box is a container update, unticking hides the list's notices at the next read.

## Decision

### Stored per client, derived from the journal

- **Table `client_notifications`** (migration 0046): `user_id`, `kind` (`items_added` | `studio_reply`), a target (the container for `items_added`, the item for `studio_reply`), the container to open, `ids` (the items added, or the reply notes), `created_at`, `updated_at`, `read_at`.
- **Grouping.** A partial unique index allows one unread notice per (user, kind, target). A new event merges its ids into the open notice and moves `updated_at`. Ten versions added in ten edits make one "10 new versions in Week 52". Once read, the next addition starts a new notice.
- **Written by a journal follower** (`clients/notifications.ts`, `ClientNotifier`), like the rollup follower (ADR-0058). It keeps a cursor row (`client_notify_cursor`) locked `FOR UPDATE SKIP LOCKED`, so several server processes never write a notice twice, and it works with no client connected. Considered: writing notices in the write's own transaction. A playlist edit goes through the generic batch path (`applyBatch`), and hooking client logic into it would put client rules into every write. The follower reads the journal, as notifications (ADR-0023) and rollups do.
- **Not journaled.** A notice is a per-reader view of events already in the journal, like studio notifications (ADR-0023). It is not a business record, and marking one read is personal state.

### Only what the client may see at that moment

- **Items added.** An update of a container type (`client.sharing` containers) whose items field gained ids. The candidates are the client accounts in the client groups of the container's project. Each candidate's scope is read with `loadClientScope`, the same function every client read uses. A candidate gets a notice only when the container is in its scope, and only for the added ids that are live items of it in its scope. A storage change of shares (rows today, a playlist field next) changes only `loadClientScope`, not this code.
- **Studio reply.** A `_client_note` event whose author is a studio account. Candidates are the members of the thread's group (every group of the project for a note to all groups). A candidate gets a notice only when `FeedbackService.clientFeedback` (the code behind the client's GET) lists that note for them.
- **Read through the same filter.** `GET /api/client/notifications` checks every notice against the reader's current scope and access. A notice whose container or item is no longer visible is left out. Item counts count only the ids still in the list. Names come through the client's access. Nothing in a notice row is shown as stored.

### Live

After a batch writes notices, the follower sends `NOTIFY client_notifications` with the user ids. The client channel sends those users' sockets `{ t: "notifications", unread }`, counted with the same visibility check. The header badge updates live, and the list is read when the panel opens (small, at most 50). Marking read (`POST /api/client/notifications/read`) notifies the same way, so the reader's other tabs update.

### Email later

An email channel plugs in beside the in-app list: a sender that reads unsent `client_notifications` rows (a later `emailed_at` column), checks them against the scope again at sending time, and batches them per client. Generation and grouping stay as they are. That is why the rows hold ids and targets, not rendered text.

## Consequences

- One scope read per candidate client per qualifying event batch. Clients are few, and container list edits and studio replies are rare next to other writes. Other events are not read at all (the follower selects only the container types and `_client_note`).
- A notice is not written for a change made while the follower is behind; it catches up from its cursor. Notices start from the migration's position: earlier additions do not notify.
- Opening a notice marks it read. "Mark all as read" clears the badge.
