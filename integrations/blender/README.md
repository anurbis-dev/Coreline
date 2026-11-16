# Cuetrack for Blender

Viewport sidebar, category Cuetrack. The agent must be running.

Install:
1. Zip the `cuetrack` folder (the one that contains `__init__.py`).
2. In Blender open Edit → Preferences → Add-ons → Install and pick the zip.
3. Enable Cuetrack.
4. Open a 3D Viewport, press N, and choose the Cuetrack tab.
5. Leave the add-on enabled. App key, extension, work template, and publish template are add-on preferences (defaults `blender`, `blend`, `shot_work`, `shot_publish`).

The panel, top to bottom: task list (name, status, due), Use, Open, Save version, Publish (optional description), a status dropdown for the selected task's type, and Hand in.

Tests (no Blender): `python -m unittest discover -s integrations/common/tests` and `python -m unittest discover -s integrations/blender/tests`.
