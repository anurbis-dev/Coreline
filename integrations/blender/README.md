# Coreline for Blender

Viewport sidebar, category Coreline. The agent must be running.

With Coreline Deck (ADR-0052): nothing to install. When the project enables the Coreline plugin for Blender (the default), Blender started from Deck or from the web's "Open in" gets `--python <Deck>/integrations/blender/deck_startup.py`, which enables this add-on for that session only (it is not added to your add-ons or saved in your preferences, so it uses its default settings). An add-on you installed and enabled yourself wins.

Install by hand (Blender started without Deck):
1. Zip the `coreline` folder (the one that contains `__init__.py` and `coreline_common/`). The add-on is self-contained: `coreline_common` is its copy of `integrations/common/coreline_common`.
2. In Blender open Edit → Preferences → Add-ons → Install and pick the zip.
3. Enable Coreline.
4. Open a 3D Viewport, press N, and choose the Coreline tab.
5. Leave the add-on enabled. App key, extension, work template, publish template, linked entity types, and the default linked type are add-on preferences (defaults `blender`, `blend`, `{link}_work`, `{link}_publish`, `shot,asset`, `shot`). `{link}` becomes the type the task is linked to, so an asset task uses `asset_work` and a shot task `shot_work`.

The panel, top to bottom: the active task (the one the buttons act on), the task list (name, status, due), Use, Open, Save version, Publish (optional description), a status dropdown for the active task's type, and Hand in. Open, Save version, Publish, and Hand in are disabled until there is an active task. Open refuses while the scene has unsaved changes. Save version never overwrites an existing file.

Upgrading from Cuetrack (ADR-0035): the add-on installed before the rename keeps working until it is replaced. Install the `coreline` zip, then disable and remove the old Cuetrack add-on. Its preferences are not carried over: set them again.

After changing `integrations/common/coreline_common`, run `npm run sync:integrations` to refresh the add-on's copy.

Tests (no Blender): `python3 -m unittest discover -s integrations/common/tests` and `python3 -m unittest discover -s integrations/blender/tests` (imports the add-on from a copied folder with a stub `bpy`).

Connected programs (ADR-0047): while the add-on is enabled, the plugin reports this Blender (`bpy.app.version_string`) to the agent and keeps the registration alive, with the active task, so Coreline Deck lists it. Disabling the add-on or quitting Blender says goodbye. An agent that is not running, or one too old to know `/programs`, is not an error.
