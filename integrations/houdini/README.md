Install: set HOUDINI_PACKAGE_DIR to integrations/houdini/packages, restart Houdini, then open the Cuetrack shelf tool or the Cuetrack Python Panel pane (the package adds integrations/houdini to HOUDINI_PATH and PYTHONPATH).
The agent must be running.
Six actions, in order: Tasks (name, status, due), Use, Open, Save version, Publish (optional description), and Hand in, plus a status dropdown filled from the task type.
App key houdini, ext hip, and templates shot_work and shot_publish are editable constants in integrations/houdini/cuetrack/__init__.py.
Houdini is not executed in CI.
