# Cuetrack for Premiere

The agent must be running.

1. Premiere Pro 25.6 or later: Settings → Plugins → Enable developer mode, then restart.
2. Install UXP Developer Tool 2.2 or later.
3. In UDT, Add Plugin and choose this folder (the one that contains `manifest.json`).
4. Start Premiere, click Load in UDT, and accept the local-file and loopback network permissions.
5. Open Window → UXP Plugins → Cuetrack.

Task list (name, status, due), then Use, Open, Save version, Publish (optional description), the status dropdown, and Hand in.

UXP cannot see CUETRACK_TASK_* from launch; Use stores the task, and the panel otherwise reads GET /context.

Open and save use Premiere UXP calls that exist since 25.6: `Project.open`, `Project.getActiveProject`, `project.path`, `project.save`, and `project.saveAs` (`require("premierepro")`). None of those calls is missing. There is no CEP or ExtendScript path.

Tests stay the shared `node --test integrations/common/client.test.js`. This host does not add one.
