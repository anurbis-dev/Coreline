# Cuetrack desktop agent (spike)

A local daemon that keeps a cache of the user's views and serves it over localhost, so integrated software (Blender first) opens tasks without a network round trip. See ADR-0011.

1. Create an API key: `POST /api/auth/api-keys` (signed in as the user the agent works for).
2. Write `~/.cuetrack/agent.json`:

```json
{
  "server": "http://127.0.0.1:3000",
  "apiKey": "ctk_...",
  "port": 7801,
  "views": [{ "name": "my_tasks", "type": "task", "filter": { "field": "assignees", "op": "contains", "value": { "me": true } } }]
}
```

3. `npm start -w @cuetrack/agent`. On first start it adds `localToken` to the config file.
4. Local API (send `X-Cuetrack-Agent-Token: <localToken>`): `GET /status`, `GET /views/<name>`, `GET /records/<type>/<id>`, `GET /events` (server-sent events of cache changes), `POST /launch { app, task: { type, id } }` (starts a program from `"apps"` in the config with the task context in its environment; see ADR-0014 and `integrations/blender`).
