# Coreline for Premiere

The agent must be running.

Coreline Deck installs this panel by itself (ADR-0056): UXP plugins take no path from the launching process, so the installed Deck packs this folder into a `.ccx` and installs it through Creative Cloud's plugin installer (UPIA) when a project enables the Coreline plugin for Premiere Pro, updates it when Deck brings a changed panel, and installs it again when it went missing. The Premiere Pro tile shows the state. The panel's name in Creative Cloud is "Coreline for Premiere Pro"; its label in Premiere Pro is "Coreline".

A launch from Deck or from the web waits for that install when the panel is missing or outdated (at most 20 s; then Premiere Pro starts anyway and the result says why). Deck also installs the panel at its start for every project of the person that enables the plugin, so the wait is rare.

The panel is installed for every project, as UXP plugins are. When the project at hand switches the Coreline plugin off for Premiere Pro in its project configuration, the panel shows "Coreline is switched off for this project in the project configuration" instead of the task actions (the task list and Use stay, to pick a task of another project). The project at hand is the active task's project, else the project Deck last started Premiere Pro in (the agent's `GET /plugins`).

The steps below load it by hand from this folder, for development (a development run of Deck does not install panels).

Upgrading from Cuetrack (ADR-0035): the plugin id is now `com.coreline.premiere`. In UDT remove the old Cuetrack entry and Add Plugin from this folder again. Until then the old panel keeps working with the agent.

1. Premiere Pro 25.6 or later: Settings → Plugins → Enable developer mode, then restart.
2. Install UXP Developer Tool 2.2 or later.
3. In UDT, Add Plugin and choose this folder (the one that contains `manifest.json`).
4. Start Premiere, click Load in UDT, and accept the local-file and loopback network permissions.
5. Open Window → UXP Plugins → Coreline.

The panel shows the active task (the one the buttons act on), then the task list (name, status, due), Use, Open, Save version, Publish (optional description), the status dropdown for the active task's type, and Hand in. The action buttons are disabled until there is an active task.

UXP has no process environment: the panel reads `~/.coreline/agent.json` for the agent's port and token, and says so when it cannot. CORELINE_TASK_* from launch are not visible; Use stores the task, and the panel otherwise reads GET /context.

Open and save use Premiere UXP calls that exist since 25.6: `Project.open`, `Project.getActiveProject`, `project.path`, `project.save`, and `project.saveAs` (`require("premierepro")`). None of those calls is missing. There is no CEP or ExtendScript path. Save version never overwrites an existing file. Templates are `{link}_work` and `{link}_publish`, with the task's linked entity type (shot or asset) for `{link}`.

`client.js`, `actions.js`, and `strings.js` are copies of `integrations/common`. UXP can only import files inside the plugin folder. After changing the shared files, run `npm run sync:integrations`.

Tests stay the shared `node --test integrations/common/client.test.js`. This host does not add one.

Connected programs (ADR-0047): while the panel is loaded, the plugin reports this Premiere (`require("uxp").host.version`) to the agent and keeps the registration alive, with the active task, so Coreline Deck lists it. UXP has no reliable unload hook, so after Premiere quits the agent drops the entry when its heartbeats stop (45 s). An agent that is not running, or one too old to know `/programs`, is not an error.
