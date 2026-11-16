# Cuetrack for Photoshop

The agent must be running.

Install:

1. Photoshop → Settings → Plugins → Enable Developer Mode.
2. Plugins → Development → Load Plugin… and select this folder's `manifest.json`.
3. Open Plugins → Cuetrack.
4. The panel reads `CUETRACK_AGENT_URL` and `CUETRACK_AGENT_TOKEN` first, then `~/.cuetrack/agent.json` (`port`, `localToken`) when UXP full file access allows that read.
5. If the sandbox cannot read that home file, set those two variables to the same port and local token before starting Photoshop.

Task list (name, status, due), then Use, Open, Save version, Publish (optional description), status dropdown, Hand in. The line under the buttons is the action message. UXP cannot see CUETRACK_TASK_* from launch; Use stores the task, and the panel otherwise reads GET /context.

Open, save, and save-as call the Photoshop UXP DOM: `app.open`, `document.save`, and `document.saveAs`. The manifest sets API version 2 so that DOM is present. `saveAs` is the format object, so a `.psd` is `document.saveAs.psd`. DOM calls run inside `executeAsModal`, which Photoshop requires around document changes. No CEP or ExtendScript. The manifest allows network access because the agent port comes from discovery; the panel only requests that agent URL.

Tests: `node --test integrations/common/client.test.js`
