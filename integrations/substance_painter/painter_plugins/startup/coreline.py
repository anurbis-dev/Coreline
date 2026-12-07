"""Starts the Coreline dock when Coreline Deck starts Painter (ADR-0052).

Deck puts integrations/substance_painter/painter_plugins first on
SUBSTANCE_PAINTER_PLUGINS_PATH when the project enables the Coreline plugin, and
Painter starts every module in its `startup` folder. This module has the same
name as the plugin, so a startup link the artist made to coreline.py is the same
plugin and the dock opens once. It loads the real coreline.py by path, under its
own module name, and passes Painter's calls on.
"""

import importlib.util
import os

_PLUGIN = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "coreline.py"))
_spec = importlib.util.spec_from_file_location("coreline_painter_plugin", _PLUGIN)
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)

start_plugin = _module.start_plugin
close_plugin = _module.close_plugin
