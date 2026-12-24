# ADR-0091: Outgoing webhooks on journal events

- Status: accepted
- Date: 2026-12-24

## Context

The gap audit (2026-12-22, row 12 in `docs/plans/shotgrid-parity.md`) lists "reaching outside" as what a studio asks for in its second month: tell Slack or Discord when a shot goes Final, start a render-farm job when a version is submitted, keep a bidding spreadsheet or an in-house tool in step. ShotGrid does this with webhooks (admin-defined, per entity type and event kind, signed) and with its Python event daemon. The owner decided that built-in automation comes first (2026-12-23); it is merged (ADR-0087). Webhooks are the second half: they follow the journal **asynchronously** and only send data out; they never write records (ADR-0087's split: rules change data inside the write, webhooks reach outside after commit).

What exists:

- **The journal (ADR-0007)** is the event stream: every change is an event with a monotonic `seq`, its transaction (`tx_seq`), actor, type, id, op, project, per-field `[before, after]` changes, `source` (ADR-0079) and `rule_id` (ADR-0087). `EventBuffer.flush` wakes listeners with `pg_notify('events', seq)` after the insert; commit order is `seq` order. Events are never rewritten or deleted.
- **Journal followers** already run after commit with a cursor row locked `FOR UPDATE SKIP LOCKED`, so several processes never do the same work twice: the rollup follower (ADR-0058, `rollup_cursor`) and the cost follower (ADR-0088).
- **The activity feed (ADR-0021, ADR-0068)** turns events into what a reader may see: events of types and records the reader cannot see are left out, changes are stripped to visible fields, updates that touched only hidden fields are left out, automation is named to administrators only.
- **pg-boss** runs background jobs in the worker (ADR-0013): media, moves, cleanup, retention.
- **API keys and the CLI (ADR-0012)** are the way scripts pull data today; a script that wants to react to changes must poll `/api/activity` or hold a WebSocket open.

How others do it, and what to keep:

- **GitHub:** per hook a URL, content type, a secret (HMAC-SHA256 of the body in `X-Hub-Signature-256`), and a list of events; a "ping" on creation; a delivery log of the last days with request, response and "Redeliver"; no automatic retry; hooks are disabled after sustained failure. Good: the delivery log and redeliver, the ping, the signature. Weak: no retries.
- **Stripe:** signed with a timestamp (`t=…,v1=…` over `t.body`) so replays are refused; retries with exponential backoff for up to three days; the endpoint is disabled after days of failure with an email first; at-least-once with an event id for deduplication; no ordering promise. Good: the timestamped signature, the backoff, the event id.
- **Linear:** per hook resource types (issues, comments, ...), payload carries `action`, `type`, `data` (the record) and `updatedFrom` (previous values); retries at 1 minute, 1 hour, 6 hours; disabled after repeated failure. Good: record plus previous values in one payload, scoped to a team.
- **Jira:** webhooks with a JQL filter and event kinds; admins only. Good: the filter in the product's own query language.
- **Slack incoming webhooks:** answer 410 / 404 when the hook was removed on their side. Good: treat "gone" as final.

Constraints: rule 1 (hooks are data, edited in the admin panel; no entity type in code), rule 2 (configuration changes are journaled), rule 3 (a field the receiver's user may not see never leaves the server), rule 4 (the one filter language), rule 6 (no write gets slower), rule 9 is unaffected, rule 10 (honest states in the admin screen), ADR-0012 (a CLI command per capability).

## Options considered

1. **Send from the write path (after commit, in the request).** Simple, but a slow receiver slows or loses the user's request, a server restart loses sends, and retries need a queue anyway. Skipped.
2. **A pg-boss job per event, retried by pg-boss.** Uses what exists, but pg-boss cannot keep events of one record in order (its retries reorder them), its job archive is not a delivery log an administrator can read, and a burst of 20,000 events (an import) becomes 20,000 jobs per hook.
3. **A journal follower that fans events out into a delivery table, and pg-boss jobs that send what is due.** The delivery table is the queue, the order and the log; pg-boss only wakes senders (one per hook at a time), schedules retries and runs pruning. Chosen.
4. **Code hooks run by the server (ShotGrid's event daemon).** Breaks rule 1, needs a sandbox; a studio that wants code runs it at the receiving end of a webhook. Skipped.

## Decision

Option 3.

### A webhook (schema is data)

Webhooks live in the metadata table `webhooks` (migration 0040), edited in Admin → Webhooks and with `coreline webhooks`, never in code. A webhook has:

- a stable `key` (`KEY_RE`, unique, never reused while the hook exists) and a display `name`, an optional `description`;
- `url`: `https://…`; `http://` only for a target on the operator's private allowlist (see Network safety);
- `run_as`: the **service user** whose read access shapes every payload (see Permissions);
- `types`: the entity types it is about (stable keys, at least one);
- `ops`: a subset of `create`, `update`, `delete`, `restore`, `purge`;
- `fields` (optional): an `update` counts only when one of these fields changed (ADR-0087's "only when these fields change");
- `filter` (optional, per type): a filter in the one filter language (ADR-0006), validated against the service user's view of the schema, so it can name only fields that user may see;
- `projects` (optional): a list of project ids; null means every project;
- `include_record`: whether the payload carries the record (default true) or only the event;
- `enabled`, and the delivery state kept by the server: `failing_since`, `consecutive_failures`, `disabled_reason` (`manual`, `failing`, `gone`, `backlog`, `run_as`);
- `secret`: 32 random bytes, shown once (see Signing).

```json
{
  "key": "shots_final_to_slack_bridge",
  "name": "Shots going Final",
  "url": "https://hooks.example.com/coreline",
  "run_as": 42,
  "types": ["shot"],
  "ops": ["update"],
  "fields": ["status"],
  "filter": { "shot": { "field": "status", "op": "is", "value": "fin" } },
  "projects": null,
  "include_record": true,
  "enabled": true
}
```

Saving validates against the schema with errors pointing into the definition (`/filter/shot/value`). A later schema change can break a hook (a type retired, a filter field retyped or hidden from its service user): such a hook is marked **broken** with the reason when the schema loads, gets no new deliveries, and shows as broken in the list and in `coreline webhooks list` (the same rule as ADR-0087's broken rules: schema edits never wait on hooks).

Only record events of entity types are delivered. System events (`_settings`, `_role`, users, pipeline, schema) are administrator audit, not data for outside tools; a later ADR can add them if a studio asks.

Creating, editing, enabling, disabling, rotating the secret and deleting a hook write `_webhook` journal events (rule 2), with the changed settings and never the secret. A deleted hook's pending deliveries are cancelled; its log stays until pruned.

### Delivery: from the journal, at least once, in order per record

**The dispatcher** is a journal follower in the worker process (where pg-boss and the network calls already live, away from the API process): `LISTEN events` plus a poll every 5 seconds, a one-row cursor `webhook_cursor` locked `FOR UPDATE SKIP LOCKED` (as the rollup follower), batches of 500 events after the cursor. For each batch, in one transaction:

1. Hooks are compiled when the schema loads (indexed by type), so events of types no hook watches cost one map lookup.
2. An event matches a hook when its type, op, project and `fields` match, it is newer than the hook's `created_seq`, and the hook is enabled and not broken.
3. The filter is evaluated **in SQL, one statement per hook and type per batch**, against the records as they are when the dispatcher reads the batch (normally within a second of the commit), with the service user's access (their row conditions included: a record the service user cannot see never matches). A deleted record is checked as it is in the Trash. A `purge` has no row left: it matches only hooks with no filter whose service user may see purged records of the type (`seesPurged`, ADR-0081).
4. An update whose changed fields are all hidden from the service user does not match (the activity feed's rule).
5. Matching pairs become rows of `webhook_deliveries` (`id` uuid, `hook_id`, `seq`, entity type and id, state `pending`, `next_attempt_at = now()`), and the cursor moves past the batch. The pg-boss send job of each hook that got rows is started (see below).

The cursor starts at the current journal position when the migration runs: changes before it are never sent. The rows and the cursor commit together, so a crash re-reads the batch and never loses or doubles a delivery.

**The sender** is a pg-boss queue `webhook-send` with one job per hook that has due work, deduplicated by pg-boss's singleton key (the hook id), so a hook has at most one sender at a time; different hooks send in parallel (worker setting, default 4). A job:

1. Takes the hook's due deliveries in `seq` order, **skipping any whose record has an older delivery of the same hook still pending** (head of line per record: a receiver never sees a record's update before its create, nor two updates swapped). Records do not wait on each other.
2. Builds each payload at send time (see Payload), sends it with up to 4 requests in flight per hook, and records the attempt.
3. Success (any 2xx): state `delivered`. Failure: `next_attempt_at` by the backoff below, or state `failed` after the last attempt, which also releases the next delivery of that record.
4. Schedules itself again with `startAfter` the hook's earliest `next_attempt_at`, if any. A sweep every minute (pg-boss schedule) starts jobs for hooks with due rows, so a lost job delays a delivery by at most a minute.

**Retries:** 8 attempts at about 0, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h (±10 % jitter), so a receiver down for most of two days still gets everything. A `429` or `503` with `Retry-After` waits that long instead (capped at 1 hour). `410 Gone` is final at once: the delivery fails and the hook is disabled (`gone`), as Slack's removed hooks answer. Redirects are not followed (a 3xx is a failure), so a hook cannot be bounced to an internal address.

**Auto-disable:** a hook whose attempts have all failed for 24 hours, with at least 10 failed attempts (`failing_since`, `consecutive_failures`; any success resets both), is disabled (`failing`). So is a hook whose pending deliveries pass 50,000 (`backlog`; a receiver down for days behind an import) and a hook whose service user is deactivated or deleted (`run_as`). Administrators get an in-app notification (ADR-0023) naming the hook and the reason. A disabled hook gets no new deliveries; its pending ones wait and resume when it is enabled again, except those older than 7 days, which expire (state `expired`). Events while it was disabled are not sent later: the receiver catches up through the API (`/api/activity` with `from`, or a view) if it needs to.

**At least once:** a delivery whose answer was lost is sent again. Every payload carries the delivery id (also in a header): receivers deduplicate on it. The same event to the same hook always has the same delivery id.

**Delivery log:** `webhook_deliveries` keeps per delivery its state, attempt count, `next_attempt_at`, and the last 10 attempts (time, duration, HTTP status or error code, the first 2 KB of the response body) and the last request body (up to the payload limit). Rows older than 14 days are pruned daily (pg-boss schedule); pending rows are never pruned, only expired. Administrators can redeliver any delivery (it becomes `pending` with a fresh attempt count, keeping its id).

### Payload

One JSON object per event (receivers group by `tx` if they want a transaction at a time):

```json
{
  "delivery": "8f1c2e2a-…",
  "hook": "shots_final_to_slack_bridge",
  "sent_at": "2026-12-24T10:15:02.411Z",
  "event": {
    "seq": 18234, "tx": 18230, "at": "2026-12-24T10:15:01.902Z",
    "op": "update", "type": "shot", "id": 512, "project": 7,
    "actor": { "id": 9, "login": "ann", "name": "Ann" },
    "automation": false,
    "changes": { "status": ["ip", "fin"] }
  },
  "record": { "id": 512, "version": 14, "code": "SH040", "status": "fin", "...": "…" }
}
```

- `event.changes` comes from the journal and is stripped to fields the service user may see now (finance fields included in that check, ADR-0088).
- `event.automation` is true when an automation rule wrote the event; the rule is named only when the service user is an administrator (ADR-0087, ADR-0068).
- `record` is the record as the service user may see it **at send time** (so a retry carries the latest state, with `version` to order it), or `null` for a purged record, a record the service user can no longer see, or a hook with `include_record: false`. Query fields (ADR-0070) are computed for the service user like any read. File fields carry file ids, never storage paths or signed URLs.
- A payload over 256 KB is sent without `record` and with `"truncated": true`; the receiver fetches the record through the API.
- A test send has `"event": { "op": "ping", ... }` and no record.

Headers: `Content-Type: application/json`, `User-Agent: Coreline-Webhooks/1`, `Coreline-Delivery: <id>`, `Coreline-Event: <type>.<op>`, `Coreline-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`. During a secret rotation the header carries two `v1` values (old and new secret) for 24 hours, so receivers can switch without dropping deliveries.

### Signing

- The secret is 32 random bytes, encoded `whsec_<base64url>`, shown once when the hook is created and when it is rotated (API answer, admin screen with a copy button, CLI output), never again and never in the journal or logs.
- The server must keep it to sign, so it cannot be a hash. It is stored encrypted with AES-256-GCM under a key derived from `SESSION_SECRET` with HKDF (info `coreline webhook secrets v1`), so a stolen database backup alone cannot forge deliveries. The worker gets `SESSION_SECRET` in Compose. If `SESSION_SECRET` changes, secrets can no longer be read: those hooks show "Secret unreadable, rotate it" and send nothing, rather than sending unsigned.
- Receivers verify with a constant-time compare and refuse timestamps older than 5 minutes (replays). The admin screen and `docs/API.md` show a verification snippet (Node and Python).

### Permissions (rule 3)

- **Only administrators** create, edit, test, read and redeliver hooks and their logs (routes and CLI answer 403 to others). Choosing a service user exports data with that user's read rights, so a non-administrator choosing would read as someone else.
- **Every payload is what the service user may read**, through the same `Access` the API uses: types, records (row conditions), fields (field rules, finance), automation attribution. Events of records or fields the service user cannot see never produce a delivery, and nothing hidden is in one. A studio makes a user per integration (for example `slack-bridge`, no password, a role that sees shots' code and status only); the admin screen suggests that, and warns when the chosen user is an administrator ("sees every field").
- **Permissions are applied at send time** (the payload is built per attempt), so a field hidden from the service user after the event and before a retry is not sent. The filter was applied at dispatch, with the access of that moment; a delivery whose record the service user can no longer see at send time is sent with `record: null` and changes stripped to what is still visible, or dropped (state `skipped`) when nothing is left.
- The log's request bodies are payloads already stripped for the service user; only administrators read them.

### Network safety (SSRF)

The sender is the only code that opens connections to hook URLs, test sends included, and it:

- accepts `https://` URLs, and `http://` only for allowlisted private targets; no credentials in the URL; any port;
- resolves the host itself, refuses the request if **any** resolved address is loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16 including cloud metadata, fe80::/10), carrier-grade NAT (100.64/10), unspecified, multicast, broadcast, documentation or benchmarking ranges, or an IPv4-mapped / NAT64 form of these, and then **connects to the address it checked** (a custom `lookup` on the HTTPS agent), so DNS rebinding between check and connect cannot reach an internal host; TLS still verifies the certificate against the host name;
- does not follow redirects and sends no proxy credentials or cookies;
- has an operator allowlist `WEBHOOK_ALLOW_PRIVATE` (environment, comma-separated CIDRs or host names; empty by default) for studios whose pipeline server is on their LAN. It is set by whoever runs the server, not in the admin panel, so an administrator account alone cannot point hooks at internal services.

Limits: connect 5 s, whole request 10 s, response read up to 16 KB (the rest discarded), request body up to 256 KB.

### Test send

`POST /api/webhooks/:key/test` (and `coreline webhooks test KEY`, and "Send test" in the editor) sends a `ping` with the same sender code (run in the API process for this one request, with the same network safety and limits), waits for the answer and returns it: status, duration, the first 2 KB of the body, or the error (DNS, refused address, TLS, timeout). It is logged as a delivery with `op: ping` but never retried and never counted toward auto-disable. Saving a new hook does not send automatically (a typo should not knock on someone's server), the editor offers the test right after.

### API and CLI (ADR-0012)

- `GET/POST /api/webhooks`, `GET/PATCH/DELETE /api/webhooks/:key`, `POST /api/webhooks/:key/enable|disable|rotate-secret|test`, `GET /api/webhooks/:key/deliveries?state=&before=`, `GET /api/webhooks/deliveries/:id`, `POST /api/webhooks/deliveries/:id/redeliver`.
- `coreline webhooks list | show KEY | create @file | update KEY @file | enable KEY | disable KEY | delete KEY | rotate-secret KEY | test KEY | deliveries KEY [--state S] | delivery ID | redeliver ID`.

### Admin screen

Admin → Webhooks, following `docs/ui-states.md`:

- **List:** name, URL host, types, and a state that says what is true: Active; Active, failing since … (n attempts) once a delivery has failed; Disabled (by whom); Disabled automatically with the reason (receiver kept failing for a day / receiver said the hook is gone / backlog over 50,000 / service user deactivated); Broken with the schema reason; Secret unreadable. Empty state explains what webhooks are for and offers "New webhook".
- **Editor:** URL, service user (with the administrator warning), types, event kinds, fields, filter (the filter builder of views and automation), projects, include record; "Send test" with a visible "Sending…" until the answer and the answer shown as it came; the secret shown once after creating or rotating, with copy and a note that it will not be shown again.
- **Deliveries:** newest first with state (Pending, next try at …; Delivered; Failed after n tries; Expired; Skipped), filter by state, details with every attempt, the request body and the response; "Redeliver" stays visible as "Queued" until the next attempt answers. While the worker is not running, pending deliveries say "Waiting for the worker" rather than "failed".
- Works at phone width (rule 8): the list becomes cards, details open full screen.

### Performance (rule 6)

- **The write path does not change:** no query, trigger or lock is added to `applyBatch`; the only cost is the `pg_notify` that already exists. Writes keep their budgets with any number of hooks.
- New budget, measured in the build PR: a matching event's first attempt starts **under 2 s p50** after commit on an idle system, and the dispatcher keeps up with **2,000 events per second** with 20 hooks (one SQL statement per hook and type per batch of 500).
- Indexes: `webhook_deliveries (hook_id, state, next_attempt_at)` for due work, `(hook_id, entity_type, entity_id, seq) WHERE state = 'pending'` for the per-record head of line, `(created_at)` for pruning.

## Consequences

- Studios can connect Slack, Discord, render farms and in-house tools without polling, with the data a chosen user may read and nothing more.
- Receivers must deduplicate by delivery id and verify the signature; `docs/API.md` documents both, with snippets.
- The worker becomes required for webhooks (it already is for media). It needs `SESSION_SECRET` and, where used, `WEBHOOK_ALLOW_PRIVATE`.
- Rotating `SESSION_SECRET` means rotating every webhook secret; the admin screen says so.
- Not done in this decision: system events (settings, roles, schema), one delivery per transaction instead of per event, payload templates (Slack-formatted messages: a receiver or a small bridge formats them), action-menu items that call URLs (ShotGrid's "action menu items", a later ADR), non-administrators managing hooks, mutual TLS.
- Built in steps, each its own pull request: (1) migration 0040, the hook model, validation, API, CLI, journaled config; (2) dispatcher, sender, signing, network safety, retries, auto-disable, pruning, measurements; (3) admin screen.

## Amendment: building the sender (2026-12-24, part 3)

Decided while building the dispatcher and the sender; the rest of the decision holds.

- **One waiting sender job per hook, exclusivity in the table.** `webhooks.send` uses pg-boss's `short` policy (one waiting job per singleton key, the hook id), not a singleton: pg-boss 10's `stately` fetch stalls the whole queue while the oldest waiting job's hook still has a job running. Instead a delivery is **claimed with a lease** (its `next_attempt_at` moved a minute ahead under `FOR UPDATE SKIP LOCKED`) before it is sent, so two runs of one hook never send a delivery twice, and head of line per record keeps the order. **No self-scheduling with `startAfter`:** a job delayed to a retry time would hold the hook's one waiting slot and block an earlier wake. A run sends until nothing is due (or a minute has passed, then it queues itself again); retries, all at least a minute away, are started by the minute sweep.
- **Redeliver restarts a delivery's `created_at`,** so it tops the log and the 7-day expiry and 14-day pruning count from the redelivery (a 10-day-old delivery redelivered must not expire at the next sweep).
- **The dispatcher survives one hook's failing filter:** each hook's match statement runs under a savepoint; a hook whose statement fails gets nothing from that batch and the others go on. Hooks whose service user is gone are turned off after the batch commits, in their own transactions (the journal counter is not held while a batch matches).
- **The backlog limit is counted by the minute sweep**, not in every dispatcher batch: counting every hook's queue per 500 events made an import's fan-out quadratic. A hook over 50,000 is turned off up to a minute later.
- **Deleted, then purged.** The dispatcher checks a `delete` against the record in the Trash; if the record was purged before the dispatcher read the event, the `delete` has no row to match and is not sent (the `purge` is, to hooks whose service user sees purged records). A `delete` dispatched before the purge and sent after it goes with `record: null` to service users who see purged records of the type, and is `skipped` for the others.
- **Payload additions:** `record_in_trash: true` when the record is in the Trash at send time (a retry of an update made before the delete); `event.rule: { key, name }` for an administrator service user (the decision's "named only when the service user is an administrator").
- **The key `deliveries` is reserved:** `/api/webhooks/deliveries/:id` reads the delivery log.
- **Admin notice:** auto-disable writes the `_webhook` event (actor null, with `detail`) and a notification row per active administrator on that event; the Inbox shows it to administrators only ("Coreline turned off the webhook …" with the reason). The Admin → Webhooks screen (part 4) links it.
- **Measured** (`webhooks-bench.test.ts`): dispatcher 2,370–2,570 events per second with 20 hooks writing 125,000 deliveries; first attempt 13–15 ms p50 after commit for dispatch and send, plus the worker's 1 s job polling.

## Amendment: the admin screen (2026-12-24, part 4)

Product choices made while building Admin → Webhooks, following Stripe's endpoint pages, GitHub's "Recent deliveries" and Linear's webhook settings; the rest of the decision holds. No server change.

- **A page per hook, the list stays short.** The list shows name, state badge, receiver host, types and events, and the reason line when something is wrong (failing since …, turned off by Coreline and why, broken with the schema reason, secret unreadable), each with what to do next; its actions are only "Open" and "Turn on / off". Everything else lives on the hook's page `/admin/webhooks/:key` (Stripe's endpoint page): what it sends, as whom (the administrator warning), "Send test", "Edit", "Turn on / off", "Rotate secret", "Delete", how a receiver checks the signature (Node and Python), and the delivery log. The Inbox notice "Coreline turned off the webhook …" opens that page; `_webhook` journal events link to the list.
- **Creating:** the editor saves, the secret is shown once in a dialog that closes only with "Done", not with Escape or a back gesture (copy button, "it will not be shown again"), then the hook's page opens with "Send a test to check that the receiver answers" (GitHub sends a ping on its own; we do not, a typo should not knock on someone's server). Rotating asks first, says the old secret keeps signing for 24 hours, and shows the new one the same way.
- **The editor is a form, not JSON:** types, events, "only when these fields change" (shown while Updated is ticked), a filter per chosen type in the filter builder of views and automation, projects (when a chosen type is project-scoped), include the record. It offers what the administrator sees; the server checks against the service user and its refusals (`details.errors[].at`) show beside the part they point at (URL, service user, types, events, fields, the type's filter, projects). Scripts that want JSON use `coreline webhooks create --file`.
- **Delete** asks first and says what happens: sending stops, waiting deliveries are cancelled, the log stays 14 days, the key stays taken. There is no restore (the API has none), so the hook does not appear in Admin → Trash.
- **The delivery log** is newest first with a state filter, "Show more" and "Refresh"; a delivery opens in a dialog (full screen on a phone) with every attempt (status or failure kind, time, duration, Retry-After, the answer's first 2 KB), the request body and "Redeliver". After "Redeliver" the dialog says "Queued" and reads the delivery again every 3 s while it is due within 15 s, so the answer appears without a reload. Deliveries are not journal events, so there is no realtime stream for them: the log refreshes on request and on the actions taken on the page (rule 5 covers record views; this administrator diagnostic reads on demand).
- **"Waiting for the worker"** is told from the data: a pending delivery due for more than 3 minutes (two minute-sweeps and a lease) has not been picked up, so its badge says "Waiting for the worker" and the dialog says to check that the worker runs, instead of a retry time already gone. No heartbeat was added for this. A turned-off hook's pending deliveries say "Waiting: the webhook is off" instead (the sender skips them on purpose), and the dialog does not poll them.
- A test's answer shows on the page as it came ("The receiver answered 200 in 12 ms", or "No answer: the host name could not be resolved"), and the test appears at the top of the log.

## Amendment: the ordering test (2026-12-24, part 5)

"One record's deliveries go in order" failed once under full-suite load. Cause: the test, not the sender. The sender sends up to `IN_FLIGHT` deliveries of different records at once, so sh100's and sh101's creates reach the receiver in either order; the test receiver handed its one canned `500` to whichever request arrived first, so under load sh101 got the failure and the assertions on order and states broke. Delaying sh100's request by 50 ms reproduced it every time. Per-record order held in every run: the claim never takes a delivery while an older one of the same record is pending (leased ones included), so a record's update is never sent before its create. The test now fails sh100's create by delivery (`/order sh100.create`), compares sends across records as a set (no order is promised between records), and keeps the strict per-record checks. No product change.
