# ADR-0032: The same artist actions in every DCC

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
- The active task is `context.json` in the signed-in user's data folder next to the agent config (`~/.cuetrack/users/<hash>/`, ADR-0033), reached only through `GET /context` and `PUT /context` `{ type, id }` (mode 600). Environment variables `CUETRACK_TASK_TYPE` and `CUETRACK_TASK_ID` win once, as the initial selection when the file is missing. They do not overwrite the file.
- Six actions, same English labels everywhere: **Tasks** (`GET /views/my_tasks`), **Use this task**, **Open** (newest work file on disk), **Save version** (`POST /workfile`, then the host saves), **Publish** (host saves, then `POST /publish`), **Hand in** (`POST /update` sets the type's status field, the key `status_choices` returns, to a status key from the schema).
- Every panel shows the active task (the one the actions use, not the highlighted row) and loads the status dropdown for that task's type. Open, Save version, Publish, and Hand in stay disabled until a task is resolved. Refresh (and Use while the list is empty) reloads the list and the active task with a freshly discovered agent, so a panel built while the agent was down recovers without restarting the host; Blender recovers through its event listener.
- Open refuses while the host reports unsaved changes ("save or discard your changes first"); hosts where opening adds a document (Photoshop, Premiere, Designer) report none. Save version refuses a path that already exists, so a race with another seat never overwrites a file; the next press gets the next version. Publish sends the extension of the file being published, not the host's default.
- Work and publish templates are host preferences that may contain `{link}`: the shared `templates_for` replaces it with the first of the host's link types (`shot`, `asset`) that is the task's own type or the type of one of its entity links, read from `GET /records`. A task without such a link uses the host's default (`shot`; `asset` for Painter and Designer). This mirrors the `shot_*` / `asset_*` names in `templates/pipeline-default.json` without the agent knowing about them; a follow-up can move the choice into the pipeline configuration and the agent.
- Cache reads use a 5 s timeout. Work file and publish calls touch storage and use 900 s. A timeout is its own error (`AgentTimeout`) with its own message; for publish it says the agent may still finish and to check before publishing again. Requests to the agent never go through a system proxy, so the local token cannot leak to one.
- `POST /update` `{ type, id, version, fields }` proxies one `POST /api/batch` update. A 409 returns the server's current record. The cache updates itself through the existing sync. The agent does not write the cache by hand.
- `GET /meta/:type` proxies `GET /api/schema` (already filtered by the agent's API key), kept in memory and dropped when sync receives a `schema` event. The response is only what a panel needs: for each field, `key`, `label`, `type`, and for `status` fields the non-hidden statuses `{ key, label, color }`.
- `POST /workfile` with `latest: true` returns `{ path, version, exists }` for the highest version already on disk, or `{ exists: false }` when the next version would be 1. The call without `latest` stays the next-version path.
- If `views` in the agent config is an empty array, the agent subscribes one view: name `my_tasks`, type `task`, filter `{ field: "assignees", op: "contains", value: { "me": true } }`, sort by `due` ascending. A non-empty `views` is left as written.
- Shared logic lives in the package `integrations/common/cuetrack_common/` (Python, stdlib only) and in `integrations/common/*.js` for the UXP panels. The package has a unique name, so adding `integrations/common` to `sys.path` cannot shadow another plugin's `client` or `actions`. Host code is the panel plus `current_path`, `has_unsaved_changes`, `open_file`, `save`, and `save_as`. Status keys come from schema, never from hardcoded `rev` or `fin`.
- Copies exist where a host cannot load files from outside its own folder: Blender installs an add-on by copying its folder, and a UXP plugin can only import files inside the plugin. The Blender add-on carries `cuetrack/cuetrack_common/`; Photoshop and Premiere carry `client.js`, `actions.js`, and `strings.js`. `npm run sync:integrations` (`tools/dev/sync-integrations.mjs`) writes them; `client.test.js`, the Blender test, and CI (`--check`) fail when a copy differs from its source.
- The integrations' i18n layer is one string table, `cuetrack_common/strings.json`, read by `strings.py` and mirrored in `strings.js` (a test keeps them equal). Panel labels and action messages are ids in that table; actions return `code` and `params` next to the English `message`, so a later locale is a second table, not a code change. Errors the agent or server wrote pass through as their own text.
- UXP panels have no process environment. They read `~/.cuetrack/agent.json` through `localFileSystem: fullAccess`; `CUETRACK_AGENT_*` and `CUETRACK_TASK_*` apply only to the Python hosts. Their network permission is limited to `http://127.0.0.1` and `http://localhost`.
- Catalog only, no new launch behavior: Premiere and Substance Designer join the software catalog and the `app` choices in `templates/pipeline-default.json`.

These routes are the localhost agent. They are not new server capabilities, so ADR-0012 (a CLI command for every new server capability) does not apply.

## Consequences

- An artist can open a DCC by hand and still see the task chosen on this machine. A status change in the browser reaches an open panel through `GET /events`.
- Hosts that cannot be imported without the DCC binary are not executed in CI. `integrations/common` tests are the gate, with stub modules for the host glue (dirty checks, Designer's package, Maya's deferred shelf) and a Blender test that imports the add-on from a copied folder with a stub `bpy`. The Blender add-on stays the reference for button order and messages.
- Editing `integrations/common` needs `npm run sync:integrations` before committing; tests say so when it is missing.
- If a Premiere or Photoshop UXP call does not exist, that host stops and says so in its README. No CEP or ExtendScript stack.
- Anything that can read `~/.cuetrack/agent.json` can call the agent as the signed-in user. That is the same trust boundary as the local token file today.
