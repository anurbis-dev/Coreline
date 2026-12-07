"""Maya startup when this folder is on MAYA_SCRIPT_PATH. Adds the Coreline shelf button and
reports this Maya to the agent (Coreline Deck's connected programs, ADR-0047).

userSetup.py runs before Maya builds its main window, so the shelf is added
with executeDeferred, which runs once the UI exists (and not at all in batch mode).
"""

import os
import sys

import maya.utils

_parent = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
if _parent not in sys.path:
    sys.path.insert(0, _parent)

import coreline  # noqa: E402

maya.utils.executeDeferred(coreline.startup)
