"""Maya startup when this folder is on MAYA_SCRIPT_PATH. Adds the Cuetrack shelf button."""

import os
import sys

_parent = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
if _parent not in sys.path:
    sys.path.insert(0, _parent)

import cuetrack

cuetrack.install_shelf()
