# ADR-0052: Deck projects, plugins loaded on launch, and installed software in presence

- Status: accepted
- Date: 2026-12-03
- Extends: ADR-0018 (project software), ADR-0049 (Coreline Deck), ADR-0050 (web to Deck commands)
- Depends on: ADR-0051 (`software.<key>.plugins` in the pipeline configuration)

## Context

The owner wants Coreline Deck to show, for the signed-in person, the projects they work on, and for the chosen project the software that project allows and this computer has, with a launch button each. The plugins a project enables for a program must load when it starts, without each artist installing them. The web's "Open in" should know what a workstation has installed, and should work from any record of a project, not only a task. Opening a specific entity from Deck itself is out of scope for now (the web does that, down to a task).

Before this decision:

- Deck listed projects as expandable sections and showed each project's software when opened; nothing said which plugins were active or whether a program was connected.
- Every Coreline integration was installed by hand (an add-on zip, a `MAYA_SCRIPT_PATH`, a Houdini package directory, a Painter startup link, a Designer preference, a UXP developer load).
- The web could not tell whether a program was installed on a Deck: `not_installed` came back after the click (ADR-0050, "Consequences").
- A pipeline configuration change reached nobody live: the agent and the web re-read it after a minute.

## Options considered

**Loading plugins on launch**

1. **Copy or link the plugin into each host's user folders on first launch.** Works for every host that has a user plugin folder, but writes into the artist's own settings, survives Deck's uninstall, and must be repaired after every Deck update.
2. **The host's own search-path variables, set only for the process Deck starts.** Nothing is written to the artist's folders; the plugin is there exactly when the project enables it and Deck started the program. Not every host has such a variable (Blender ignores `PYTHONPATH` and its user-scripts variable replaces the artist's own add-ons; UXP panels have no environment at all).
3. **A studio-wide install by an administrator.** Out of Coreline's hands, and the per-project switch in ADR-0051 would mean nothing.

**Where installed software reaches the web**

1. **A new message type on the agent's socket.** Clean, but servers from ADR-0050 would answer it with an error.
2. **New optional fields of the existing `deck` message, sent again when they change.** ADR-0050 servers ignore unknown fields and already replace a Deck that declares itself again (same device, `since` kept).

## Decision

**Deck window.** A project picker (the signed-in person's projects, `GET /api/me/projects`; Deck remembers the last one per server and user in its own `settings.json`) and, for the chosen project, a grid of the software its configuration allows. Each tile: a neutral glyph (the program's initials, no vendor logo), the name, the version when one allowed install exists or a version picker when several do, and Launch (project context only; no entity). Allowed software that is not installed, or installed only in versions the project does not allow, is shown greyed with the reason. Badges list the plugins the project enables and how each loads (below), and a "Connected" badge shows a program of that kind running in this project now, from the agent's `/programs` registry, live. "Look again" rescans the disk. The connected-programs list and the settings stay. The grid follows the window's width down to one column.

**Live configuration.** When a pipeline configuration is saved, the server's realtime hub sends `{ t: "pipeline", project }` (project null for the studio configuration, which every project builds on) to the project's members and to admins; the message carries only the id, and the configuration itself is read through the permission-checked API. The agent drops its cached copy and sends `event: software { project }` on `/events`; Deck's window reads that project's software again. The web drops its cached program list for "Open in". Nothing polls.

**Plugins load through each host's search path (option 2), set only in the launched process.** When `coreline` is among the enabled plugins of that software (ADR-0051: missing `plugins` means `["coreline"]` for software Coreline integrates, an empty list disables), the agent's launch (the same code for Deck's Launch and the web's commands) adds:

| Host | How | Loading |
|---|---|---|
| Blender | arguments `--python <integrations>/blender/deck_startup.py`, which puts that folder on `sys.path` and enables the `coreline` add-on with `default_set=False` (not written into the preferences); an add-on the artist enabled themselves wins | auto |
| Maya | `MAYA_SCRIPT_PATH` += `integrations/maya/coreline` (Maya runs every `userSetup.py` on its script path) | auto |
| Houdini | `HOUDINI_PACKAGE_DIR` += `integrations/houdini/packages` (the existing package adds `HOUDINI_PATH` and `PYTHONPATH`) | auto |
| Substance 3D Painter | `SUBSTANCE_PAINTER_PLUGINS_PATH` += `integrations/substance_painter/painter_plugins` (its `startup/coreline.py` loads the plugin; same module name as a manual startup link, so the dock opens once) | auto |
| Substance 3D Designer | `SBS_DESIGNER_PYTHON_PATH` += `integrations/substance_designer` | auto |
| Photoshop, Premiere Pro | UXP panels cannot be given a path by the launching process | manual: installed once, shown as "install once" |

- Entries are **prepended** to the value the process would otherwise get (the agent's environment, then the project's `env`), with the OS path separator, never replacing the studio's value, and skipped when already present. On Windows a variable is found whatever the case of its name.
- Without a project (a bare launch) there is no configuration, so nothing is added; a disabled plugin adds nothing.
- Plugin keys other than `coreline` (a studio's own) are listed with loading `unavailable`: Deck does not ship them and adds nothing.
- The plugins ship with Deck: `integrations/` goes into the installer's resources (tests and caches left out); in development the repository's folder is used. Deck names the folder to its agent in `CORELINE_PLUGINS_DIR`; an agent started by hand from source finds the repository's folder; the bundled agent without Deck adds no plugins. `GET /status` reports `pluginsDir`, and the smoke check of every OS asserts that each host's loader file is there.
- `GET /software?project=` lists `plugins: [{ key, loading: auto | manual | unavailable }]` per program; a launch answers the same list, so Deck can say that Photoshop's panel needs installing.

**Context of a launch.** `POST /launch` and the `launch` command take `entity: { type, id }` as an alternative to `task`: any record of a project (a shot, an asset, a sequence, the project itself). Its project is its `project` link (or itself for a project). The program gets `CORELINE_ENTITY_TYPE` and `CORELINE_ENTITY_ID` for every record context (a task included), and `CORELINE_TASK_*` only for a task; only a task can become the active task. A record of no project is refused (`not_in_project`).

**Installed software in presence (option 2).** The `deck` message gains optional `features: ["launch_entity"]` and `software: [{ key, versions: [string | null], configured? }]` (protocol stays 1). The agent scans once at start and declares again after any scan whose result differs. The server keeps both in presence (64 programs, 16 versions each, malformed entries dropped) and sends them in `decks` snapshots and deltas. A command with `entity` goes only to a Deck with `launch_entity` (else 409 `deck_unsupported`). A Deck from before this decision has `software: null`: the web then cannot tell and lets the Deck answer.

**Web "Open in"** is on the page of every record that belongs to a project. A program is disabled with "Not installed on {device}" when the chosen Deck reports software and has no version of it that the project allows (the same prefix rule as the agent). On a non-task record, launching sends `entity` and there is no "Set as active task"; a Deck without `launch_entity` shows a hint to update it.

**CLI.** `coreline decks` shows the new fields; `coreline deck launch TYPE ID --entity` sends a record context.

## Consequences

- An artist gets the Coreline panel in Blender, Maya, Houdini, Painter and Designer by starting the program from Deck or the web, in exactly the projects that enable it, and nothing changes in their own preferences or folders. Starting the program from the OS menu does not load it (unless they installed it by hand, which keeps working).
- Photoshop and Premiere still need the one-time UXP install; Deck says so on the tile and after a launch.
- Designer may still require the plugin to be enabled once in its Plugin Manager; a host test in each program is still to do (no DCC runs in CI).
- Houdini registers itself in connected programs when its panel or shelf tool is first opened, as before (a startup hook is a later step).
- A pipeline change now costs one tiny realtime message per member connection.
- The web can grey out programs a workstation lacks before the click; versions the project allows are compared the same way on both sides.
- The installer grows by the size of `integrations/` (well under 1 MB).
