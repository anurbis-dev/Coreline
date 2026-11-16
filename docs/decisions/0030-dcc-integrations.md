# ADR-0030: The same artist actions in every DCC

- Status: accepted
- Date: 2026-11-16

## Context

Artists work inside Blender, Maya, Houdini, Substance Painter, Substance Designer, Photoshop, and Premiere. They need to pick a task, open its work file, save a version, publish, and hand the task in, with the same labels and the same results in every host. The agent already keeps a permission-filtered cache and a localhost API (ADR-0011, ADR-0014, ADR-0016). The web client is the place to browse the whole project. A desktop shell is not part of this decision.

## Options considered

1. **Each host talks to the server.** Every plugin would repeat sign-in, permissions, sync, and path templates, and a status change in the browser would need a second connection per host.
2. **A tray or Electron window owns the panel.** The artist would leave the DCC to do the work, and a DCC opened by hand would not share the same task. Out of scope.
3. **Thin plugins talk only to the agent.** One shared action core calls the localhost API. Each host only draws the panel and opens or saves files.

## Decision

Option 3.

- Plugins discover the agent by reading `~/.cuetrack/agent.json` (`port`, `localToken`) when `CUETRACK_AGENT_URL` and `CUETRACK_AGENT_TOKEN` are absent. That is the same local token as today. There is no second auth scheme, and the existing Origin and Host checks stay.
- The active task for this machine is `~/.cuetrack/context.json` (`GET /context`, `PUT /context` `{ type, id }`, mode 600). Environment variables `CUETRACK_TASK_TYPE` and `CUETRACK_TASK_ID` win once, as the initial selection when the file is missing. They do not overwrite the file.
- Six actions, same English labels everywhere: **Tasks** (`GET /views/my_tasks`), **Use this task**, **Open** (newest work file on disk), **Save version** (`POST /workfile`, then the host saves), **Publish** (host saves, then `POST /publish`), **Hand in** (`POST /update` sets `status` to a key from the schema).
- `POST /update` `{ type, id, version, fields }` proxies one `POST /api/batch` update. A 409 returns the server's current record. The cache updates itself through the existing sync. The agent does not write the cache by hand.
- `GET /meta/:type` proxies `GET /api/schema` (already filtered by the agent's API key), kept in memory and dropped when sync receives a `schema` event. The response is only what a panel needs: for each field, `key`, `label`, `type`, and for `status` fields the non-hidden statuses `{ key, label, color }`.
- `POST /workfile` with `latest: true` returns `{ path, version, exists }` for the highest version already on disk, or `{ exists: false }` when the next version would be 1. The call without `latest` stays the next-version path.
- If `views` in the agent config is an empty array, the agent subscribes one view: name `my_tasks`, type `task`, filter `{ field: "assignees", op: "contains", value: { "me": true } }`, sort by `due` ascending. A non-empty `views` is left as written.
- Shared logic lives in `integrations/common/` (Python, stdlib only) and `integrations/common/client.js` for the UXP panels. Host code is the panel plus `current_path`, `open_file`, `save`, and `save_as`. Status keys come from schema, never from hardcoded `rev` or `fin`.
- Catalog only, no new launch behavior: Premiere and Substance Designer join the software catalog and the `app` choices in `templates/pipeline-default.json`.

These routes are the localhost agent. They are not new server capabilities, so ADR-0012 (a CLI command for every new server capability) does not apply.

## Consequences

- An artist can open a DCC by hand and still see the task chosen on this machine. A status change in the browser reaches an open panel through `GET /events`.
- Hosts that cannot be imported without the DCC binary are not executed in CI. `integrations/common` tests are the gate. The Blender add-on stays the reference for button order and messages.
- If a Premiere or Photoshop UXP call does not exist, that host stops and says so in its README. No CEP or ExtendScript stack.
- Anything that can read `~/.cuetrack/agent.json` can call the agent as the signed-in user. That is the same trust boundary as the local token file today.
