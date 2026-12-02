# Coreline desktop agent (spike)

The desktop window (`apps/desktop`, ADR-0033) signs in and starts this process. You can still run it by hand with a config file:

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
5. Local API (send `X-Coreline-Agent-Token: <localToken>`): `GET /status`, `GET /views/<name>`, `GET /records/<type>/<id>`, `GET /events` (server-sent events of cache changes), `GET /meta/<type>` (field key, label, type, and non-hidden statuses), `POST /update { type, id, version, fields }` (one batch update; 409 passes the server's current record through; the cache updates only through sync), `POST /workfile` (`latest: true` is the highest version on disk), `GET /context` and `PUT /context { type, id }` (the active task in `context.json` in the user's data folder `users/<hash>/` next to the config, mode 600; a missing file is `{ "type": null, "id": null }`). The agent does not read `CORELINE_TASK_TYPE` / `CORELINE_TASK_ID` and does not overwrite `context.json` from them. `POST /launch { app, task: { type, id } }` starts a program from `"apps"` in the config with the task context in its environment (see ADR-0014 and `integrations/blender`). `POST /shutdown` stops the agent (the desktop window uses it, ADR-0033). Connected programs (ADR-0047): `POST /programs { id, program, version?, pid?, project?, task? }` registers a plugin's program and, repeated every `heartbeatMs` (15 s, in the answer), is its heartbeat; `DELETE /programs/<id>` removes it; `GET /programs` lists the live ones with `startedAt` and `lastSeen`. An entry not refreshed for `expiresMs` (45 s) is dropped. Changes also go to `GET /events` as `event: programs` `{ upserted, removed }`. Details in `docs/API.md`. The agent exits when the server answers 401 to its key. The cache belongs to one server and user: in `users/<hash>/` next to the config, or at `cachePath`, which is emptied when another user's agent opens it. If you change `apiKey` by hand, the `user` and `keyHash` the desktop window wrote no longer count. See ADR-0032.
