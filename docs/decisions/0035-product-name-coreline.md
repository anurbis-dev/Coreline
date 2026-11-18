# ADR-0035: Product name Coreline

- Status: accepted
- Date: 2026-11-18

## Context

The product was built under the working name Cuetrack. The owner chose the final name: **Coreline** for display, `coreline` for identifiers, `@coreline/*` for the npm scope and `CORELINE_*` for environment variables. The old name is spread over UI strings, package names, the CLI, environment variables, the agent's config folder, a localhost HTTP header, the desktop URL scheme, the DCC plugins, browser storage, the session cookie, the deployment scripts and the docs.

Existing installations must keep working without a manual step: the owner's Windows PC (PostgreSQL in `%LOCALAPPDATA%\Cuetrack\pgdata`, started by `start-cuetrack.cmd`, real backlog data), rented servers installed with `deploy/install.sh`, the Codespaces setup and the cloud test environment (`DATABASE_URL=postgres://cuetrack@localhost:5432/postgres`), and artists' machines with `~/.cuetrack/agent.json` and installed plugins.

## Options considered

1. **Rename everything, including database names and volumes.** One name everywhere, but every existing database, Docker volume and data directory would need a migration with a backup, and a mistake loses data.
2. **Rename only what people see.** Cheap, but code, commands and variables keep a name nobody uses any more, and every new contributor or agent has to learn two names.
3. **Rename every name in code and in the product, keep stored identifiers, and read the old names as fallbacks for one transition period.**

## Decision

Option 3.

Renamed:

- The display name in every UI string (`apps/web`, `apps/desktop`, DCC `strings.json`), page titles, `/health` (`name: "Coreline"`), README, AGENTS.md and the docs. ADRs keep their history; current docs say Coreline.
- npm packages `@coreline/*` and the root package `coreline`.
- The CLI is `coreline` (`apps/cli/bin/coreline.js`). `cuetrack` stays as a second bin name (`apps/cli/bin/cuetrack.js`) that runs the same CLI, for one transition period.
- Environment variables `CORELINE_*`. The old `CUETRACK_*` name is read when the new one is unset, through one helper per language: `envVar` in `@coreline/shared/node` (server, CLI, agent), `envVar` in `apps/desktop/src/legacy.js`, `env_var` in `coreline_common/client.py`, `envVar` in `integrations/common/client.js`, a nested default in `deploy/docker-compose.yml`. `deploy/lib.sh` also renames `CUETRACK_PORT` and `CUETRACK_BIND` in an existing env file. When the agent starts a program it sets both names (`CORELINE_TASK_ID` and `CUETRACK_TASK_ID`, and so on), so plugins and studio scripts that still read the old names keep working.
- The config folder `~/.coreline` (agent, desktop, CLI; the per-user data folders of ADR-0033 live inside it). On start, when `~/.coreline` is missing and `~/.cuetrack` exists, it is renamed. If the rename fails because the folders are on different devices, it is copied and the old folder is left. If it fails for another reason (on Windows, an agent of the old version still holds its cache open), the old folder is used this time and the move is tried again on the next start. After a rename, `~/.cuetrack` becomes a link to `~/.coreline` (a junction on Windows; a failure to link is ignored), so plugins from before the rename, which read only `~/.cuetrack/agent.json`, keep finding the agent.
- The localhost header `X-Coreline-Agent-Token`. The agent accepts `X-Cuetrack-Agent-Token` too, so plugins installed before the rename keep working. During the transition the desktop window and the plugins send both names with the same token: an agent started before the rename runs detached and reads only the old one, and without it the window could neither see nor stop that agent. The agent version is now 0.1.0, so the window never reuses an agent from before the rename (0.0.0) and replaces it.
- The desktop URL scheme `coreline://`.
- DCC plugins: modules `coreline` and `coreline_common`, the Blender add-on id, Blender class prefixes (`CORELINE_OT_*`), Maya, Houdini (package, shelf, Python panel), Substance Painter and Designer module names, the UXP plugin ids and manifest names. Until a plugin is replaced, the old one keeps working against the new agent: the old header is accepted, both variable names are set, and `~/.cuetrack` links to the new folder. New plugins read `~/.coreline/agent.json`, then `~/.cuetrack/agent.json`. What an existing install needs after the update, per host (also in each integration README):
  - Installed copies (the Blender add-on zip, the Photoshop and Premiere UXP plugins, whose ids changed): install or load the new plugin once and remove the old Cuetrack entry. Blender add-on preferences are not carried over.
  - Maya: `integrations/maya/cuetrack` stays as a two-file shim (`userSetup.py` and `__init__.py` loading `coreline`), so a `MAYA_SCRIPT_PATH` and shelf buttons from before the rename keep working. Re-point `MAYA_SCRIPT_PATH` to `integrations/maya/coreline`.
  - Substance Painter: `substance_painter/cuetrack.py` stays as a one-file shim importing `coreline`, so a startup link made before the rename keeps working. Replace the link with one to `coreline.py`, and keep only one of them.
  - Substance Designer: no shim, because the plugin folder would then hold two plugins with the same dock. Enable Coreline in Tools > Plugin Manager after the update.
  - Houdini: `HOUDINI_PACKAGE_DIR` stays the same and loads `coreline.json`. The shelf and the Python Panel are now named Coreline: add them again.
  The shims and links are removed together with the other fallbacks.
- Browser storage: keys start with `coreline-` instead of `ct-`. A value under the old key is moved to the new key the first time it is read, so themes, layouts and column widths survive.
- The session cookie is `coreline_session`. The server also accepts `cuetrack_session` and clears it on the next sign-in or sign-out, so nobody is signed out by the upgrade.
- Local Windows scripts: `start-coreline.cmd` and `stop-coreline.cmd`. `start-cuetrack.cmd` and `stop-cuetrack.cmd` stay as one-line wrappers for the owner's habit. The data folder is `%LOCALAPPDATA%\Coreline`, but when it does not exist and `%LOCALAPPDATA%\Cuetrack` does, the scripts (`tools/dev/local-data.ps1`) keep using the old folder and print a one-line hint: a live PostgreSQL data directory is never moved automatically. The owner can stop the server and rename the folder at any time. Dumps are named `coreline-*.dump`; the 30 newest of both names are kept.
- After the pull, an existing checkout still links `node_modules/@cuetrack/*`, so the server could not start. `tools/dev/start-local.ps1` (both start scripts) and `.devcontainer/start.sh` run `npm install` first when `node_modules/@coreline/shared` is missing or `package-lock.json` is newer than `node_modules/.package-lock.json`. The CLI prints an "npm install" hint instead of a stack trace when a `@coreline/` package is missing.
- Codespaces and workflow names, the Codespaces mount point (`/workspaces/coreline`, set by its own Compose file; a codespace picks it up on its next rebuild), log prefixes, temporary file names.

Kept, with the reason:

- The PostgreSQL user and database `cuetrack` (docker-compose files, `install.sh`, `restore.sh`, `.env.example`, CI, the Codespaces and cloud `DATABASE_URL`). Existing databases use them; renaming needs a data migration and buys nothing, because nobody sees them. New installs use the same internal name.
- The Compose project name of the default instance, `cuetrack` (`deploy/lib.sh`). Compose derives volume and container names from it (`cuetrack_pgdata`, `cuetrack_files`); a new name would start an empty database next to the real one. `CORELINE_INSTANCE` still selects other instances.
- File format identifiers `cuetrack-schema` and `cuetrack-pipeline` inside exported schema and pipeline documents, and in `templates/`. Studios keep such files; a format tag is like a magic number and must not change with marketing. The download is named `coreline-schema.json`.
- Token prefixes `ctk_` (API keys) and `cts_` (sessions): keys already handed out start with them. The `ct-` prefix of custom elements, CSS classes and DOM event names is an internal namespace in code (about 2,700 uses), not the product name.
- Stored data: journal events, settings keys, the backlog project record "Cuetrack" on the owner's server (`tools/dev/setup-backlog.mjs` and `docs/backlog.md` still look it up by that name), the R2 bucket `cuetrack`.
- History: migration and ADR file names, commit history, the names in old ADRs and `docs/STATUS.md` history.
- The GitHub repository: the owner renames it in GitHub Settings (anurbis-dev/CueTrack to Coreline); GitHub redirects the old URL, so remotes keep working; the docs contain no links to the repository.

## Consequences

- When the transition support is removed later, the `~/.cuetrack` compatibility link must be unlinked, never deleted recursively: on Windows PowerShell 5.1 `Remove-Item -Recurse` on a junction deletes the contents of `~/.coreline`.

- One name in code, commands and the product; `git grep -i cuetrack` shows only fallbacks, wrappers, kept identifiers and history.
- The fallbacks are deprecated. After one transition period (when the owner's PC and every studio have run the new version and reinstalled the plugins), a later change removes the `cuetrack` bin, the `CUETRACK_*` fallbacks, the old header, the legacy cookie, the old storage keys, the `*-cuetrack.cmd` wrappers, the second token header the clients send, the `~/.cuetrack` link and the Maya and Painter shims.
- Tests cover the environment fallback, the config folder move and the link left at the old path, both agent token headers (and a window replacing an agent that knows only the old one), the Maya and Painter shims, and the browser storage move.
