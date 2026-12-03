# ADR-0018: Project software, detection on artists' machines, and launching in context

- Status: accepted
- Date: 2026-10-28
- Extended by: ADR-0051 (plugins per program, admin screen)

## Context

The owner wants the desktop app to find installed software. When a program is one the project uses, its icon appears in the app window and it starts in the context of the project, or directly of one of the user's tasks. The window itself comes with the frontend. This ADR covers the data and the agent behaviour behind it.

ShotGrid Toolkit keeps "software entities" with hand-written paths per OS and version. Studios end up maintaining paths for every version on every system.

## Options considered

1. **Hand-written paths per project** (Toolkit's way). Precise, but tedious, and wrong as soon as someone installs a new version.
2. **Ask the OS** (Windows registry, macOS Launch Services, Linux package managers). Complete, but three different, slow, permission-sensitive mechanisms, and still no version for many installs.
3. **A catalog of standard install locations with wildcards, plus studio locations in the configuration.**
   - A scan is a handful of directory listings, a few milliseconds.
   - The version is read from the folder name, which every major DCC includes.
   - Unusual installs are added by the studio as locations.

## Decision

Option 3.

### What the project uses

The pipeline configuration (ADR-0016) gains `software`. It is per project through overrides and pinned with the rest of the configuration.

```json
"software": {
  "blender": { "versions": ["4.2"], "args": [], "env": { "OCIO": "/studio/ocio/config.ocio" } },
  "nuke": { "label": "Nuke", "versions": ["15.0", "15.1"] },
  "comper": { "label": "Comper", "paths": { "windows": ["S:\\tools\\comper-*\\comper.exe"] } }
}
```

- `versions`:
  - lists allowed version prefixes, so `4.2` allows 4.2.x;
  - an empty or missing list allows any version;
  - the newest allowed install is started unless a version is asked for.
- `args` and `env` are passed to the program, for example OCIO or studio plugin paths.
- `paths` adds locations for programs the catalog does not know, or for studio installs. `*` matches within one folder or file name.

### Detection (agent)

- The catalog lives in `apps/agent/src/software.ts`. It covers Blender, Maya, Houdini, Nuke, Krita, Photoshop, After Effects, Substance 3D Painter, Unreal Editor, and DaVinci Resolve, with locations on Windows, macOS, and Linux.
- The catalog is knowledge about third-party software, not business data, so it lives in code. Studios extend it through the configuration without code changes.
- Scans are cached for 10 minutes. A launch that finds nothing scans again, so a fresh install is picked up.

### Agent API (localhost)

- `GET /software` lists every detected install.
- `GET /software?project=ID` lists each program the project uses, with:
  - its installed versions, each marked allowed or not;
  - `available` (some allowed version is installed);
  - label and icon.
  
  That is what the app window shows.
- `POST /launch { app, project? | task?, version? }` starts the program.
  - With a task, the project comes from the task. The program gets `CUETRACK_PROJECT_ID` and, for a task, `CUETRACK_TASK_TYPE` and `CUETRACK_TASK_ID`, plus the agent's address and token (ADR-0014).
  - A program the project does not use is refused (400).
  - A used program with no allowed install is reported (404).
  - Programs set explicitly under `apps` in the agent config still start at that path, for odd cases and tests. When the launch has a project and the project defines that program, the project's `env` is still applied. `args` from the config win; otherwise the project's `args` are used.

## Consequences

- An artist sees exactly the programs and versions the project allows. A project pinned to Blender 4.2 cannot accidentally be opened in 4.3.
- A version that does not appear in folder names (for example `/usr/bin/blender`) is detected without a version. It is allowed only when the project lists no versions.
- Adding a program for the whole studio is a configuration change. A program everyone uses and the catalog lacks is worth adding to the catalog.
