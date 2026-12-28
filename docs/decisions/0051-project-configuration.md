# ADR-0051: Project configuration: plugins per program and the admin screen

- Status: accepted
- Date: 2026-12-03
- Extends: ADR-0016 (pipeline configuration), ADR-0018 (project software), ADR-0049 (Coreline Deck), ADR-0050 (web to Deck)
- Extended by: ADR-0108 (template tokens from the schema, schema checks while typing, publish-use warnings)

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

"Project configuration" (`/admin/config`, also linked from a project's settings) edits the `software` section, and (see consequences) roots, keys, templates, publish settings, and pinning.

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
- Only the edited entry changes. The rest of the document is sent back unchanged.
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
- Roots, keys, templates, publish settings, and pinning joined the screen later (2026-12-04), in the same pattern:
  - **Roots, keys, templates** are listed per scope with the same four sources and reset as programs (`sectionRows` in `apps/web/src/lib/project-config.js`). Each dialog runs the shared `validateConfig` on the configuration the edit would give (for a project, the studio version it builds on merged with the edited override) and lists only the problems the edit brings; the server still checks against the schema. A template dialog previews the path, relative and on every system its root has, with the shared template engine.
  - **Previews** use sample values (`sampleValues`): a record field reads as `type_field`, ids and whole-number keys as 1, text keys as their default or first choice, frames as their placeholder. In a project, the project record's own fields (from `POST /api/paths/resolve` on the project) replace the samples. Picking a real shot or task would mean naming a business type in code, which rule 1 forbids.
  - **Publish settings** are one entry, inherited, replaced, or removed (`null`) by a project.
  - **Pinning**: a project shows the studio version it builds on (with date and author), pins to any of the last 50 studio versions, or follows the latest again. Both dialogs show what differs between that version and the latest one (`configDiff`: entries added, removed, and changed per section). `GET /api/pipeline/history` now also returns `createdByName` and an ISO `createdAt`; no new route was needed.
  - Every save is still one whole document with `expectedVersion`, through the existing routes, so only the edited entry changes and the 409 and validation problems show in the dialog.
  - ~~Validation messages in the dialogs are the shared validator's English text; they are not translated.~~ Superseded below.
- **Translated validation messages (2026-12-07).** `configProblems()` in `packages/shared/src/paths/config.ts` returns every problem as `{ code, params, message }`. The codes are listed in `CONFIG_PROBLEM_CODES` (`problems.ts`), and TypeScript rejects any other code. `validateConfig()` still returns the English messages, so the CLI and older clients are unchanged. An invalid save answers `details.problems` (English, as before) and `details.issues` (`[{ code, params }]`). The web shows `configProblem.<code>` with the parameters, and a system name in a parameter (`os`, `system`) gets its translated label. `newProblems` still compares by the English text. A web test fails when a code has no English string or a string has no code. One exception: `templateInvalid` carries the template engine's own English error as `{error}`, because the engine's messages have no codes yet.
- **Template preview on a chosen record (2026-12-07).** In a project's configuration, the template dialog can preview the path for any record of that project, in addition to the sample values. The administrator picks an entity type from the schema (`previewTypes`: the project's types that search can find, plus the project, without types switched off for it; no type is named in code, rule 1) and finds a record with `GET /api/search`. That record's values come from `POST /api/paths/resolve` (`templates: []`): its context records' fields and free keys. The edited, unsaved template is built from them in the browser (`previewValues`: samples, then the project's fields, then the record's non-empty values), so the preview follows the edit before it is saved. Values the record lacks keep their samples, so the path still shows. The studio scope has no project to pick from, so the picker is off there and a hint explains why. This replaces the earlier line that picking a real record would need a business type in code: the type comes from the schema.
