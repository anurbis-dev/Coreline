# Coreline for Photoshop

The agent must be running.

Coreline Deck installs this panel by itself (ADR-0056): UXP plugins take no path from the launching process, so the installed Deck packs this folder into a `.ccx` and installs it through Creative Cloud's plugin installer (UPIA) when a project enables the Coreline plugin for Photoshop, updates it when Deck brings a changed panel, and installs it again when it went missing. The Photoshop tile shows the state. The panel's name in Creative Cloud is "Coreline for Photoshop"; its label in Photoshop is "Coreline".

A launch from Deck or from the web waits for that install when the panel is missing or outdated (at most 20 s; then Photoshop starts anyway and the result says why). Deck also installs the panel at its start for every project of the person that enables the plugin, so the wait is rare.

The panel is installed for every project, as UXP plugins are. When the project at hand switches the Coreline plugin off for Photoshop in its project configuration, the panel shows "Coreline is switched off for this project in the project configuration" instead of the task actions (the task list and Use stay, to pick a task of another project). The project at hand is the active task's project, else the project Deck last started Photoshop in (the agent's `GET /plugins`).

The steps below load it by hand from this folder, for development (a development run of Deck does not install panels).

Upgrading from Cuetrack (ADR-0035): the plugin id is now `coreline.photoshop`. Load Plugin again from this folder's `manifest.json` and remove the old Cuetrack entry. Until then the old panel keeps working with the agent.

Install:

1. Photoshop → Settings → Plugins → Enable Developer Mode.
2. Plugins → Development → Load Plugin… and select this folder's `manifest.json`.
3. Open Plugins → Coreline.
4. The panel finds the agent through `~/.coreline/agent.json` (`port`, `localToken`), which it reads with the manifest's `localFileSystem: fullAccess`. UXP has no process environment, so `CORELINE_AGENT_URL`, `CORELINE_AGENT_TOKEN`, and `CORELINE_TASK_*` are not used here. If the file cannot be read, the panel says so: start the agent (it writes the file) and reopen the panel.

The panel shows the active task (the one the buttons act on), then the task list (name, status, due), Use, Open, Save version, Publish (optional description), a status dropdown for the active task's type, and Hand in. The action buttons are disabled until there is an active task. The line under the buttons is the action message. Use stores the task for this machine, and the panel otherwise reads GET /context.

Open, save, and save-as call the Photoshop UXP DOM: `app.open`, `document.save`, and `document.saveAs`. The manifest sets API version 2 so that DOM is present. `saveAs` is the format object, so a `.psd` is `document.saveAs.psd`. DOM calls run inside `executeAsModal`, which Photoshop requires around document changes. No CEP or ExtendScript. Opening adds a document, so Open has nothing unsaved to protect. Save version never overwrites an existing file. Publish sends the extension of the open file, so a `.tif` is published as `.tif`.

Templates are `{link}_work` and `{link}_publish`: the task's linked entity type (shot or asset) replaces `{link}`, and a task linked to neither uses `shot`.

Network access is limited to `http://127.0.0.1` and `http://localhost`, where the agent listens.

`client.js`, `actions.js`, and `strings.js` are copies of `integrations/common`. UXP can only import files inside the plugin folder. After changing the shared files, run `npm run sync:integrations`.

Tests: `node --test integrations/common/client.test.js`

Connected programs (ADR-0047): while the panel is loaded, the plugin reports this Photoshop (`require("uxp").host.version`) to the agent and keeps the registration alive, with the active task, so Coreline Deck lists it. UXP has no reliable unload hook, so after Photoshop quits the agent drops the entry when its heartbeats stop (45 s). An agent that is not running, or one too old to know `/programs`, is not an error.
