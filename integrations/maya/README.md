Put integrations/maya/cuetrack on MAYA_SCRIPT_PATH so Maya runs userSetup.py, which adds a Cuetrack shelf button that opens the panel. Or add integrations/maya to PYTHONPATH and run: import cuetrack; cuetrack.show().
The agent must be running.
The six buttons are Tasks, Use, Open, Save version, Publish (optional description), and Hand in. The task list shows name, status, and due. The status dropdown comes from the schema.
Edit APP_KEY, EXT, WORK_TEMPLATE, and PUBLISH_TEMPLATE at the top of integrations/maya/cuetrack/__init__.py for this seat. Asset templates are those same constants, not another code path.
There is no Maya-binary test in CI.
