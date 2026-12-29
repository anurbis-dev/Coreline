# DCC integrations — session plan

Status: ready to execute. Owner asked for one framework that behaves the same in Blender, Maya, Houdini, Substance Painter, Substance Designer, Photoshop, and Premiere: pick your task inside the app, work, publish, and hand the task in. Do this in a new session. Do not start from a desktop shell.

Talk to the owner in Russian. Code, comments, UI strings, ADR, and this file's follow-ups stay in English. Update `docs/STATUS.md` at the end.

## Decision already made

The cache is `apps/agent` (SQLite, sync by `seq`, localhost API). Plugins stay thin and talk only to the agent. A tray or Electron window is out of this plan. The web client stays the place to browse the whole project.

Write ADR-0032 before code (`docs/decisions/`, from `0000-template.md`). Branch: `stage/dcc-integrations`.

## What "the same" means

Every host implements the same six actions. Labels are the same strings, in English or Russian (ADR-0121).

1. **Tasks** — list `GET /views/my_tasks` (name, status, due).
2. **Use this task** — remember `(type, id)` for this machine. On launch from the agent, `CUETRACK_*` env wins once, then the saved choice.
3. **Open** — open the newest work file for that task if one exists on disk.
4. **Save version** — `POST /workfile`, then the host saves the current scene there.
5. **Publish** — host saves, then `POST /publish`.
6. **Hand in** — `POST /update` sets the task `status` field to the status the user picked. Status keys come from schema, never from hardcoded `rev` / `fin`.

Host-only code is: draw the panel, open a file, save, save-as. Everything else is shared.

## Phase 1 — agent contract (one implementer)

Files: `apps/agent/src/local-api.ts`, `apps/agent/src/main.ts`, `packages/shared/src/node/workflow.ts`, `apps/agent/src/agent.test.ts`, `docs/API.md`, `apps/agent/README.md`.

Add, and test in `agent.test.ts`:

- **Discover.** Document that a plugin running as the same user reads `~/.cuetrack/agent.json` (`port`, `localToken`) when `CUETRACK_AGENT_URL` / `CUETRACK_AGENT_TOKEN` are absent. Do not add a second auth scheme. Do not loosen the existing Origin and Host checks.
- **`POST /update`** `{ type, id, version, fields }` proxies one `POST /api/batch` update through the agent's existing server caller. Return the record. Pass 409 through with the server's current record. The cache updates itself through the existing sync; do not write the cache by hand.
- **`GET /meta/:type`** proxies `GET /api/schema` (permission-filtered by the agent's API key), cached in memory, dropped when sync receives a `schema` event. Response is only what a panel needs: for each field, `key`, `label`, `type`, and for `status` fields the list `{ key, label, color }` of non-hidden statuses. No admin schema editing.
- **`POST /workfile` gains `latest: true`.** Returns `{ path, version, exists }` for the highest version already on disk, or `{ exists: false }` when the next version would be 1. Today's call without `latest` stays the "next version" path. Implement next to `nextWorkFile` in `packages/shared/src/node/workflow.ts` and cover it with the existing workflow tests.
- **Default view.** If `views` in the agent config is an empty array, subscribe one view: name `my_tasks`, type `task`, filter `{ field: "assignees", op: "contains", value: { "me": true } }`, sort by `due` ascending. A non-empty `views` is left as written.
- **Active task file.** `GET /context` and `PUT /context` `{ type, id }` stored in `~/.cuetrack/context.json` next to the config (mode 600). Plugins use this so a DCC opened by hand still knows the task. Env vars do not overwrite the file; the panel applies env only as the initial selection when the file is missing.

Catalog only, no new launch behavior: add `premiere` and `substance_designer` to `apps/agent/src/software.ts` (Windows and macOS standard locations, version from the folder name when it is there). Add `substance_painter`, `substance_designer`, `premiere` to the `app` choices in `templates/pipeline-default.json`. Extend `software.test.ts` with one fake path each.

No CLI command: these routes are the localhost agent, not new server capabilities. ADR-0012 does not apply.

Done when: `npm test -w @cuetrack/agent` and the shared workflow test cover update (including 409), meta, latest work file, empty-views default, context file, and the two new catalog keys. `npm run typecheck` is clean.

## Phase 2 — shared panel core (one implementer, after phase 1 review is clean)

New package-less folder `integrations/common/` (plain Python, stdlib only, no bpy/maya/hou):

- Move the HTTP client out of `integrations/blender/cuetrack/client.py` into `integrations/common/client.py`. Blender keeps importing it (add the common folder to `sys.path` from the add-on, or vendor by shipping a copy only if path hacks fail in Blender — prefer one file on `sys.path`, do not fork the logic).
- `discover()` as specified above.
- `context_task()` reads env, then `GET /context`.
- `Host` operations the panel calls, implemented by each DCC and by a fake in tests: `app_key`, `ext`, `work_template`, `publish_template`, `current_path()`, `open_file(path)`, `save()`, `save_as(path)`.
- `actions.py`: pure functions `list_tasks`, `use_task`, `open_task`, `save_version`, `publish`, `hand_in`, `status_choices`. They take an `AgentClient` and a `Host` and return `{ ok, message, path? }`. No DCC imports.
- Tests in `integrations/common/tests/` with `python -m unittest`. Move the current blender client tests onto the common client; keep one blender test that the add-on still imports it.

Panel data the hosts render, same order everywhere:

- task list from `my_tasks`
- button Use
- button Open
- button Save version
- button Publish (optional description string argument)
- status dropdown from `status_choices` for the task type's `status` field, button Hand in

Templates stay preferences with the current Blender defaults (`shot_work`, `shot_publish`, app key, ext). Asset templates are a preference, not a second code path.

## Phase 3 — hosts (parallel, after phase 2 review is clean)

One subagent per host. Each host is a thin panel plus the four file methods. No new HTTP, no copied client.

| Host | Where | File methods |
|---|---|---|
| Blender | rewrite `integrations/blender/cuetrack/__init__.py` on `actions.py`. Panel stays Viewport sidebar, category Cuetrack. | `bpy.ops.wm.open_mainfile`, `save_mainfile`, `save_as_mainfile` |
| Maya | `integrations/maya/cuetrack/` `userSetup` or a shelf script documented in `integrations/maya/README.md`. cmds only. | `cmds.file` open, save, rename |
| Houdini | `integrations/houdini/cuetrack/` Python panel or shelf, `hou`. | `hou.hipFile` |
| Substance Painter | `integrations/substance_painter/` startup plugin, `substance_painter` module for project open/save. | Painter project API |
| Substance Designer | `integrations/substance_designer/` `sd` API. | package save / open |
| Photoshop | `integrations/photoshop/` UXP panel, `integrations/common/client.js` (same routes as the Python client, small, with a node or browser-free test of the request builder). | `app.open`, `document.save`, `document.saveAs` |
| Premiere | `integrations/premiere/` UXP panel using the same `client.js`. | project open/save via Premiere UXP. If a call does not exist in the current UXP surface, stop and write that in the README. Do not invent a CEP/ExtendScript stack. |

Each host README: install in five lines, "the agent must be running", the six buttons, how to run its tests if it has any beyond the common suite.

Blender is the reference. Other hosts match its button order and messages.

Python hosts that cannot be imported without the DCC binary are not executed in CI. Their glue stays small enough to read against `actions.py`. The common tests are the CI gate. Photoshop/Premiere: unit-test `client.js` with `node --test` if the repo can run it without a bundler; do not add a bundler or an npm dependency.

## Phase 4 — orchestrator review loop

After each phase, before the next phase starts:

1. Spawn a **new** subagent that has not seen the implementation chat. Prompt: read the phase's diff (`git diff` against the branch point), the ADR, and this plan. Look for broken behavior, missing tests, permission leaks, duplicated client logic, hardcoded statuses, and API mismatches. Do not edit files. Return a numbered list of defects with file and line, or "no defects".
2. If the list is non-empty, hand it to the implementer subagent (resume that implementer). It fixes only those items and re-runs the phase's tests.
3. Repeat with another fresh reviewer until a reviewer returns no defects, or three review rounds. On the third round, stop and report the remaining items to the owner instead of starting the next phase.

The orchestrator does not implement phase code itself. It writes the ADR only if no implementer is up yet, checks test commands itself, and updates `docs/STATUS.md` once.

## Out of scope

- Electron, Tauri, tray icon, installer, autostart.
- Changing task status from the web grid.
- New entity types, ShotGrid Toolkit engine layout, or per-DCC publish plugins for renders and textures.
- Module/auto-update of the add-ons.
- Color-managed EXR publish.

## Done for the owner

The owner can start the agent, open Blender (and the other hosts that landed) by hand, see their tasks, open the latest work file, save the next version, publish, and hand the task in. A status change made in the browser shows up on the open panel through `GET /events`.
