# Coreline desktop agent (spike)

Coreline Deck (`apps/deck`, ADR-0049) signs in and starts this process as its child (see "Child mode"). You can still run it by hand with a config file:

A local daemon that keeps a cache of the user's views and serves it over localhost, so integrated software (Blender first) opens tasks without a network round trip. See ADR-0011.

1. Create an API key: `POST /api/auth/api-keys` (signed in as the user the agent works for).
2. Write `~/.coreline/agent.json` (an existing `~/.cuetrack` from before the rename is moved there on start, ADR-0035):

```json
{
  "server": "http://127.0.0.1:3000",
  "apiKey": "ctk_...",
  "port": 7801,
  "views": [{ "name": "my_tasks", "type": "task", "filter": { "field": "assignees", "op": "contains", "value": { "me": true } } }]
}
```

`"views": []` is not saved over. The agent subscribes to one view instead: name `my_tasks`, type `task`, filter assignees contains `{ "me": true }`, sort by `due` ascending. Any non-empty `views` is used as written.

3. `npm start -w @coreline/agent`. On first start it adds `localToken` to the config file (mode 600).
4. A plugin running as the same user discovers the agent by reading `~/.coreline/agent.json` (`port`, `localToken`) when `CORELINE_AGENT_URL` and `CORELINE_AGENT_TOKEN` are absent, and calls `http://127.0.0.1:<port>`. That is the same local token. There is no second auth scheme. Requests with an `Origin` header, or a `Host` other than loopback, are still refused.
5. Local API (send `X-Coreline-Agent-Token: <localToken>`): `GET /status`, `GET /views/<name>`, `GET /records/<type>/<id>`, `GET /events` (server-sent events of cache changes), `GET /meta/<type>` (field key, label, type, and non-hidden statuses), `POST /update { type, id, version, fields }` (one batch update; 409 passes the server's current record through; the cache updates only through sync), `POST /workfile` (`latest: true` is the highest version on disk), `GET /context` and `PUT /context { type, id }` (the active task in `context.json` in the user's data folder `users/<hash>/` next to the config, mode 600; a missing file is `{ "type": null, "id": null }`). The agent does not read `CORELINE_TASK_TYPE` / `CORELINE_TASK_ID` and does not overwrite `context.json` from them. `POST /launch { app, project? | task? | entity?, version? }` starts a program in a project's, a task's or another record's context (ADR-0014, ADR-0018, ADR-0052), and loads the plugins the project enables (below). `POST /shutdown` stops the agent (Deck uses it to stop an old detached agent, ADR-0049). Connected programs (ADR-0047): `POST /programs { id, program, version?, pid?, project?, task? }` registers a plugin's program and, repeated every `heartbeatMs` (15 s, in the answer), is its heartbeat; `DELETE /programs/<id>` removes it; `GET /programs` lists the live ones with `startedAt` and `lastSeen`. An entry not refreshed for `expiresMs` (45 s) is dropped. Changes also go to `GET /events` as `event: programs` `{ upserted, removed }`. Details in `docs/API.md`. The agent exits when the server answers 401 to its key. The cache belongs to one server and user: in `users/<hash>/` next to the config, or at `cachePath`, which is emptied when another user's agent opens it. If you change `apiKey` by hand, the `user` and `keyHash` Deck wrote no longer count. See ADR-0032.

## Plugins loaded on launch (ADR-0052)

When a project enables the Coreline plugin for a program (the default for Blender, Maya, Houdini, Substance 3D Painter and Designer, Photoshop and Premiere Pro; `software.<key>.plugins` in the pipeline configuration, ADR-0051), a launch with that project makes the program load it from the plugins folder: Blender gets `--python <folder>/blender/deck_startup.py`, Maya `MAYA_SCRIPT_PATH`, Houdini `HOUDINI_PACKAGE_DIR`, Painter `SUBSTANCE_PAINTER_PLUGINS_PATH`, Designer `SBS_DESIGNER_PYTHON_PATH`, each prepended to what the studio already set. Photoshop and Premiere (UXP) are installed once by hand. The folder is `CORELINE_PLUGINS_DIR` (Deck sets it to the installer's `integrations` resources); run from source, the repository's `integrations`; otherwise none, and nothing is added. `GET /status` shows it as `pluginsDir`. The code is `src/plugins.ts`.

## Child mode (Coreline Deck, ADR-0047)

Deck starts the agent as its child and keeps the API key in the OS credential store, not in `agent.json`. The contract (`src/child.ts`):

1. **Start.** Run the agent with `--child` (`node src/main.ts --child`, or the single executable with `--child`) and `CORELINE_AGENT_CONFIG` if the config is not at `~/.coreline/agent.json`. Give it a pipe for stdin and stdout; stderr carries human-readable logs (send it to a log file).
2. **Handshake.** Write one line of JSON to stdin, ending with `\n`: `{"apiKey":"ctk_..."}`. It must be a JSON object of at most 16 KiB with a non-empty `apiKey` without whitespace. Unknown fields are refused, so a shell newer than its agent is noticed; new fields are added to the agent first. The agent waits 30 s for it. Any `apiKey` in `agent.json` is ignored with a warning on stderr and left in the file as it was: the shell owns moving it to the credential store and removing it. The agent never writes the handed-over key to disk, a log, or the environment of programs it starts. `user` and `keyHash` in `agent.json` count when `keyHash` is the SHA-256 of the handed-over key.
3. **Keep stdin open.** After the handshake, the pipe stays open for the agent's lifetime; further input is reserved and read without effect. When stdin ends or fails (the shell closed it, quit, crashed or was killed, on any OS), the agent shuts down gracefully: the local API closes, the sync stops, the cache closes, exit code 0, within 3 s.
4. **Stdout.** One JSON object per line, each with an `event` field. Ignore events you do not know.
   - `{"event":"ready","port":7801,"version":"0.1.0","owner":"<hash>","pid":1234}`: the localhost API is listening on `port` (the real port, also when the config says `0`). `owner` is the same hash `GET /status` reports. The local token for the API is in `agent.json` (`localToken`), written before this line.
   - `{"event":"unauthorized"}`: the server refused the key (401). The agent exits with 0 right after; show "signed out" rather than restarting it with the same key.
   - `{"event":"error","code":"handshake"|"config"|"<errno code>"|"crash","message":"..."}`: the agent could not start (or crashed) and exits with 1. A port already in use is `"code":"EADDRINUSE"`. The message never contains the key.
5. **Stop.** Close stdin (or `POST /shutdown`). Kill the process only if it has not exited a few seconds later.

Without `--child` nothing changes: the key is read from `agent.json`, stdin is not watched, and the start line on stdout is for people (for running the agent by hand).

## Commands from the web (ADR-0050)

After each `hello` on its sync socket the agent declares itself a Coreline Deck: `{ t: "deck", protocol: 1, device, name, version, commands: ["launch", "set_context"], features: ["launch_entity"], software }`. `software` is the installed software from the last scan (`[{ key, versions, configured? }]`); the agent scans once at start and declares itself again whenever a scan finds something different (ADR-0052). `device` is a random id in `device.json` next to the config (created on first start, mode 600, kept across sign-outs because it names the computer, not the user). `name` is `deviceName` from `agent.json`, else the host name. The server then lists the agent among the person's online Decks, and the web client's "Open in" and "Set as active task" reach it as `{ t: "command", id, kind, args, ttl }`. The agent runs them outside the sync's message queue, through the same code as `POST /launch` and `PUT /context`, and answers `{ t: "command_result", id, ok, result | error: { code, message } }`. The task is read fresh from the server with the agent's key for every command; one that no view holds is kept in memory only (plugins read it with `GET /records`), never in the cache. Once the command's `ttl` has passed the agent starts nothing and answers `timeout`. A command kind the agent does not know is answered with `unknown_command`. Details in `docs/API.md` ("Coreline Deck commands").
