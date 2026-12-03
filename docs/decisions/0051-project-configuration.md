# ADR-0051: Project configuration: plugins per program and the admin screen

- Status: accepted
- Date: 2026-12-03
- Extends: ADR-0016 (pipeline configuration), ADR-0018 (project software), ADR-0049 (Coreline Deck), ADR-0050 (web to Deck)

## Context

The owner asked for Coreline Deck to check which programs are installed on the workstation and which plugins are active for the current project configuration, and for that configuration to be edited in the admin panel.

What exists:

- The pipeline configuration (ADR-0016): a studio document plus one optional override per project, stored as versions, journaled, with pinning to a studio version.
- Its `software` section (ADR-0018): the programs a project uses, with allowed versions, `args`, `env`, and extra `paths`. The agent detects installs from a catalog in code plus those paths.
- Coreline integrations for seven hosts under `integrations/` (Blender, Maya, Houdini, Photoshop, Premiere Pro, Substance 3D Designer, Substance 3D Painter).

What is missing:

- The word "project configuration" appears nowhere, though it is what people mean.
- There is no notion of plugins. Whether the Coreline integration is loaded into a program cannot be switched per project.
- There is no admin screen: the configuration is edited with the CLI or the API.
- A save is journaled, but open screens and Decks do not hear about it.

## Options considered

1. **A new "project configuration" entity type or table.** It would duplicate the pipeline configuration's versioning, journaling, pinning, and validation. Rejected.
2. **Name the effective pipeline configuration "project configuration", and add plugins to its software entries.** No new storage. One merge, one validator, one history. Chosen.

For plugins:

- **(a) A top-level plugin catalog now** (key, label, per-OS paths, which hosts). This is the general form. But only Coreline's own integrations exist today, and a catalog with nothing to describe would be designed blind.
- **(b) A plugin list per software entry, with only the built-in key `coreline` valid now; the catalog is reserved for later.** It solves today's need and is forward compatible with (a). Chosen.

## Decision

### The concept

"Project configuration" is the name people see, in the UI and in docs, for a project's **effective pipeline configuration**: the studio document (or the studio version the project is pinned to) merged with the project's override (ADR-0016). The studio document is shown as the "studio defaults". Storage, routes, and the CLI keep the `pipeline` name, so nothing breaks.

### Plugins per program

Each `software.<key>` entry gains an optional `plugins: string[]`, the keys of the plugins enabled for that program in this project.

- `"coreline"` is Coreline's integration for that host. It is valid only for software keys Coreline ships an integration for: `blender`, `houdini`, `maya`, `photoshop`, `premiere`, `substance_designer`, `substance_painter`.
- **Missing `plugins`** means `["coreline"]` when Coreline has an integration for the software key, else `[]`.
- **An empty list** explicitly disables every plugin.
- **Validation** (shared `validateConfig`) refuses:
  - a value that is not a list of strings;
  - a key listed twice;
  - `coreline` for a program without an integration;
  - any other key.

```json
"software": {
  "blender": { "versions": ["4.2"], "plugins": ["coreline"] },
  "maya": { "plugins": [] },
  "nuke": { "versions": ["15.1"] }
}
```

A project override still replaces a whole software entry (ADR-0016 merge), so `plugins` comes with the entry it is in.

### One definition for every client

`packages/shared/src/paths/software.ts` exports:

- `CORELINE_PLUGIN` (`"coreline"`) and `CORELINE_INTEGRATIONS`, the software keys with an integration. A test keeps the list equal to the folders under `integrations/`.
- `KNOWN_SOFTWARE`: the keys and labels of the agent's detection catalog. A test in the agent keeps the two equal; the admin panel offers these.
- `enabledPlugins(softwareKey, entry)`: the rule above, for the agent, Deck, and the web.
- `availablePlugins(softwareKey)`, `softwareLabel(softwareKey, entry)`, and `pluginProblems`, which the validator uses.

### Reserved: studio plugins

A later top-level `plugins` section will be a catalog of studio plugins:

```json
"plugins": { "studio_tools": { "label": "Studio tools", "software": ["maya", "houdini"], "paths": { "windows": "S:\\pipeline\\studio_tools" } } }
```

- Keys follow the same rule as other names (lower case letters, digits, `_`). `coreline` is reserved.
- Once that catalog exists, a software entry may list a catalog key whose `software` includes it, and `availablePlugins` returns it.
- How a host loads a studio plugin (environment variables per host, as the Coreline integrations are loaded) is decided then.
- Until then the `plugins` section is an unknown section and any key other than `coreline` is refused. No configuration written today changes meaning when the catalog arrives.

### The admin screen

"Project configuration" (`/admin/config`, also linked from a project's settings) edits the `software` section.

**Scope.** The screen has a scope picker: the studio defaults, or one project (`?project=ID`). A project scope says whether the project follows the latest studio version or is pinned to one, and which version that is.

**What each program row shows:**

- the label, key, allowed versions, and enabled plugins;
- for a project, where the entry comes from: from the studio, changed in this project (naming the fields that differ), added in this project, or removed in this project.

**What an administrator can do:**

- Add a program: one from the detection catalog, or a custom key with a label and paths.
- Edit allowed versions, `env`, `args`, `paths`, and the enabled plugins (one checkbox per plugin available for that program). For a project, every field shows the studio value as a hint.
- Remove a program. For a project, a studio program is removed with `null`.
- Reset a project's entry to the studio default, which deletes the override entry.

**Saving and access.**

- Saves go through `PUT /api/pipeline` or `PUT /api/pipeline/projects/:id` with `expectedVersion`. A stale editor gets the 409 conflict and the screen shows the current document.
- Only the `software` section is touched. Roots, templates, and the rest of the document are sent back unchanged.
- The server enforces administrators-only, as for every pipeline write (rule 3). The page tells others first.

**Reading earlier studio versions.** `GET /api/pipeline?version=N` reads a studio version, so the screen compares a pinned project with the studio version it is pinned to.

### Realtime

On each `_pipeline` journal event, the realtime hub sends `{ t: "pipeline", project }` (`null` for the studio). It goes to every connection whose user may read that configuration: everyone for the studio, readers who can see the project for a project.

- The admin screen reads only the changed scope again and redraws its list. Nothing else on the page is rebuilt.
- Coreline Deck's agent holds the same socket, so it can drop its cached project software on that message.

### CLI

`coreline pipeline plugins SOFTWARE [--project ID]` shows the enabled plugins and whether they are the default. The write forms are:

- `--set a,b` sets the list;
- `--none` disables every plugin;
- `--default` removes `plugins` so the default applies.

For a project without its own entry for that program, the write copies the studio entry into the override first. `pipeline show --version N` reads an earlier studio version.

## Consequences

- Deck and the agent read `enabledPlugins` from the effective configuration and inject only those integrations when they start a program. That work is done in the agent and Deck, not here.
- Adding a host integration means adding its key to `CORELINE_INTEGRATIONS`. The folder test fails until it is added.
- Overrides stay whole-entry. Changing one field of a studio program in a project copies the entry, so later studio changes to that program no longer reach the project until the override is reset. The screen shows this as "changed in this project", with a reset action.
- Roots, keys, templates, and publish settings are still edited with the CLI or the API. They can join this screen later, in the same pattern.
