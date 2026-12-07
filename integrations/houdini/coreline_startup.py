"""Coreline at Houdini start (ADR-0047, ADR-0052): reports this Houdini to the agent, so Coreline Deck lists it
as a connected program from the moment Houdini starts, not only once the Coreline panel opens.

Houdini runs every pythonX.Ylibs/pythonrc.py on HOUDINI_PATH at start (the Coreline package puts
integrations/houdini there); each one calls start(). Batch sessions (hython, hbatch) have no UI and do not
register, like batch Maya. Kept apart from the coreline package, which imports Qt: this module imports nothing
from Houdini but hou, and never raises into Houdini.
"""

import os
import sys

# integrations/common, from this file, so Houdini's cwd does not matter (as coreline/__init__.py does).
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "common"))

# Houdini programs that never have a UI, whatever isUIAvailable says.
_BATCH = ("hython", "hbatch", "mplay")


def interactive(hou):
    """True for a graphical Houdini session, False for hython, hbatch and anything that cannot tell."""
    try:
        if not hou.isUIAvailable():
            return False
        name = str(hou.applicationName() or "").lower()
    except Exception:
        return False
    return not name.startswith(_BATCH)


def _register(hou):
    if _COMMON not in sys.path:
        sys.path.append(_COMMON)
    from coreline_common import presence
    return presence.connect("houdini", hou.applicationVersionString)


def start(hou=None):
    """Registers this Houdini with the agent once its UI is up. Returns whether it is going to register."""
    try:
        if hou is None:
            import hou
        if not interactive(hou):
            return False
        try:
            # Once the main window exists; executeDeferred only exists in a UI session.
            import hdefereval
            hdefereval.executeDeferred(lambda: _safe_register(hou))
        except ImportError:
            _safe_register(hou)
        return True
    except Exception:
        # Reporting the program is never worth failing Houdini's start.
        return False


def _safe_register(hou):
    try:
        _register(hou)
    except Exception:
        pass
