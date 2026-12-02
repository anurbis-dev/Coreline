Install: symlink coreline.py into Documents/Adobe/Adobe Substance 3D Painter/python/startup and restart Painter. Leave this folder in the repo so the plugin can add integrations/common (the coreline_common package) from its own path.
The agent must be running.
Upgrading from Cuetrack (ADR-0035): a startup link to cuetrack.py keeps working, because cuetrack.py is now a shim that loads coreline.py. Replace the link with one to coreline.py; keep only one of the two links, or Painter shows two docks. The shim will be removed.
The dock shows the active task (the one the buttons act on), then Tasks (name, status, due), Use, Open, Save version, Publish, a status dropdown for the active task's type, and Hand in. The action buttons are disabled until there is an active task.
Publish takes an optional description. Open refuses while the project needs saving. Save version never overwrites an existing file.
Templates are {link}_work and {link}_publish: an asset task uses asset_*, a shot task shot_*, and a task linked to neither uses asset_* (PainterHost.default_link).
Painter is not executed in CI; integrations/common/tests/test_hosts.py checks the host glue with a stub substance_painter.
Connected programs (ADR-0047): while the plugin is loaded, the plugin reports this Painter (`substance_painter.application.version()`) to the agent and keeps the registration alive, with the active task, so Coreline Deck lists it. Closing the plugin or Painter says goodbye. An agent that is not running, or one too old to know `/programs`, is not an error.
