# ADR-0050: Commands from the web client to Coreline Deck

- Status: accepted
- Date: 2026-12-02
- Extends: ADR-0047 ("Web to Deck"), ADR-0010 (realtime protocol), ADR-0014 (launch), ADR-0032 (active task)

## Context

People work in the web client in a browser. Some buttons there act on their workstation: "Open in Blender" for a task (start the program with the task's context, what the agent's `POST /launch` does) and "Set as active task" (the agent's `PUT /context`, which plugins read). ADR-0047 settled that these go through the server: the browser never calls the agent on localhost (the agent refuses requests with an `Origin`, browsers put localhost behind a permission prompt). The agent of Coreline Deck already keeps a WebSocket to the server (`/api/ws`, ADR-0011) for sync.

Open questions: how the server knows which agents are a person's Deck and on which computer, how the web picks one when a person has several workstations, what the messages look like, how results come back, what happens when no Deck is running, and how an older agent stays safe.

## Options considered

1. **A separate WebSocket path for Decks.** Clean separation, but a second connection per workstation, its own reconnect and authentication code, for a handful of small messages.
2. **The agent's existing sync socket, with a `deck` message.** No new connection; the agent declares itself after `hello`; presence follows the socket's life exactly.
3. **Results to the web over its realtime socket.** The web sends a command (HTTP or a socket message) and waits for a `command_result` on its socket, matched by id. Needs the tab's socket to be up, and correlation code in the web client and in the CLI.
4. **Results as the answer to the HTTP request.** The web posts the command and the server answers once the Deck answered or the timeout passed. One request, one answer; works the same for the CLI and scripts.

## Decision

Option 2 for the agent side, option 4 for results. Presence reaches the web over its realtime socket as deltas.

**A Deck identifies itself** on its sync socket right after `hello`:

`{ t: "deck", protocol: 1, device, name, version, commands: ["launch", "set_context"] }`

- `device` is a stable random id of the workstation (`[A-Za-z0-9_-]{8,64}`), created on the agent's first start in `device.json` next to the agent config (mode 600). It is per computer, not per user: it survives sign-out, which removes the user's data folder (ADR-0033), so a browser that remembered the device still finds it.
- `name` is what people see (the computer's host name, or `deviceName` in `agent.json`), at most 100 characters.
- `commands` lists the command kinds this agent can run. The server never sends a kind the Deck did not list.
- The Deck belongs to the socket's authenticated user. Any of that user's connections may declare itself a Deck; that grants nothing, because commands reach only the user's own Decks. A second declaration of the same device by the same user (a reconnect that beats the old socket's close) replaces the first.
- Presence is the socket: when it closes, the Deck is offline. It lives in memory in the server process, like realtime subscriptions. The server runs one process today; when it runs several, presence and commands move to PostgreSQL `LISTEN/NOTIFY`, which the hub already uses.

**Presence for the web.** After `hello`, every realtime connection gets `{ t: "decks", decks: [deck] }`, the user's online Decks (`{ device, name, version, commands, since }`). Each change sends `{ t: "decks", upserted: [deck], removed: [device] }` to that user's connections only, applied by `device` (rule 5). Nothing is polled.

**Sending a command:** `POST /api/me/decks/commands { id?, device?, kind, args }`.

- `kind` `launch`: `args { task: { type, id }, program?, version? }`. `program` is a software key of the task's project (pipeline configuration `software`, ADR-0018); without it the Deck starts the project's only available program or refuses. `set_context`: `args { task: { type, id } }`.
- The server checks that the user can see the task (the same query layer as every read, rule 3), before anything is sent. A hidden or missing task is 404, as everywhere else.
- Target: `device` when given (it must be one of the user's online Decks, else 409 `deck_offline`); without it, the only online Deck; with none, 409 `deck_offline`; with several, 409 `deck_choose` and `details.decks`. A Deck that did not list the kind is 409 `deck_unsupported`.
- The server sends the Deck `{ t: "command", id, kind, args, ttl }` and answers the HTTP request with the Deck's reply: 200 `{ id, device, result }`, or 502 `deck_failed` with `details { code, message }` from the Deck, or 504 `deck_timeout` after `ttl` (launch 30 s, since the first launch may scan the disk for software; set_context 10 s), or 502 `deck_gone` when the Deck's socket closed first.
- The Deck answers `{ t: "command_result", id, ok: true, result }` or `{ t: "command_result", id, ok: false, error: { code, message } }`. The Deck runs a command as soon as it arrives, outside the queue of sync messages, so neither waits for the other. `ttl` tells it how long the server waits: once that has passed (less a second for the trip), the Deck starts nothing and answers `timeout`, so a click repeated after a 504 cannot open a second copy. Results from a socket other than the one the command went to are ignored.
- **Idempotency.** `id` (`[A-Za-z0-9_-]{8,64}`, generated by the client per click; the server makes one when absent) is remembered per user for two minutes. A repeat with the same id and the same command gets the first command's answer and is never sent twice, so a retried request cannot start a program twice; the id reused for a different command is 409 `conflict`.
- **Rate limit.** 30 commands per user per minute, and at most 4 commands waiting per Deck: 429 `rate_limited`.

Why the HTTP answer rather than the web's socket: the person clicked and waits for that one answer; a request that holds it is the simplest correct correlation, needs no socket in the tab, and the CLI gets the same contract. The wait is short and bounded by `ttl`.

**Error codes the web shows.** `deck_offline`: "Coreline Deck is not running on your workstation" with the hint to start it on the workstation and sign in as the same person. `deck_choose` does not reach a person: the web shows a picker when several Decks are online and remembers the last one per browser (local storage). Deck error codes: `not_installed`, `not_in_project`, `program_required`, `task_not_found`, `unreachable`, `timeout`, `unknown_command`, `invalid`, `failed`; unknown codes show the Deck's message.

**The agent** reuses the code paths of its localhost API: `launch` runs the same function as `POST /launch`, `set_context` the same as `PUT /context`. The task is read fresh from the server for every command with the agent's own key, which is the same user, so its project and fields are current and a task the person no longer sees is refused; offline, the cached copy serves. A task no view of the agent holds is kept in memory only (served to plugins by `GET /records`, dropped on a schema event and on restart), never in the cache, which sync would not keep current. A context change is also sent on the agent's `/events` stream (`event: context`), so plugins and Deck's window follow it.

**Not journaled.** The journal records changes to server data (rule 2). A command changes none: starting a program and the active task are local to the workstation. What the program then does (publishes, updates) goes through the API and is journaled as usual. Should commands ever need an audit trail, it is a separate log, not journal events.

**Protocol versioning.** `protocol` in the `deck` message is 1. The server ignores fields it does not know and sends only declared command kinds. An agent ignores message types it does not know (sync already does), and answers a kind it does not know with `unknown_command`. An agent from before this decision never sends `deck`, so it is never offered a command; the web shows it as "not running", and the hint mentions updating.

**CLI (ADR-0012).** `coreline decks` lists the online Decks; `coreline deck launch TYPE ID [--program KEY] [--device ID]` and `coreline deck context TYPE ID [--device ID]` send commands.

**Web.** On a task's record page, an "Open in" menu lists the programs the task's project uses (`GET /api/pipeline/projects/:id/effective`, `software`) and "Set as active task". With no Deck online the button stays but its items are disabled with the hint above; presence changes update it live. On a phone-sized screen the button shrinks to its icon and works the same: the command runs on the workstation, the phone only sends it (rule 8).

## Consequences

- One connection per workstation carries sync, presence and commands; a closed socket is an offline Deck at once, with no heartbeat of its own.
- The web cannot tell which programs are installed on a Deck; a missing program is reported by the Deck (`not_installed`) after the click. Sending each Deck's installed software with its presence is a later step if people need it.
- A task opened this way that is not in the agent's views is held in memory as of the last command, not followed live; plugins see its fields as of that moment until the next command.
- Presence and commands are per server process; several server processes need the `LISTEN/NOTIFY` step first.
