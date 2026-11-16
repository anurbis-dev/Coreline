# Cuetrack for Blender

Shows the current task from the Cuetrack desktop agent in the 3D Viewport sidebar (tab "Cuetrack") and updates it live when someone changes the task elsewhere. See ADR-0014.

Install: zip the `cuetrack` folder, then in Blender open Edit → Preferences → Add-ons → Install and pick the zip, and enable "Cuetrack".

Start Blender from the agent so it knows the task: add Blender to the agent config (`"apps": { "blender": { "path": "/path/to/blender" } }`) and call `POST /launch { "app": "blender", "task": { "type": "task", "id": 123 } }` on the agent (the web client and CLI will offer this as a button and a command).

Tests (no Blender needed): `python -m unittest discover -s integrations/common/tests` for the shared client and actions; `python -m unittest discover -s integrations/blender/tests` checks the add-on still imports that client.
