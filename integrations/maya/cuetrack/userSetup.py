"""Maya startup for a MAYA_SCRIPT_PATH set before the rename (ADR-0035): loads the Coreline panel.

Point MAYA_SCRIPT_PATH at integrations/maya/coreline instead; this folder will be removed.
"""

import os
import sys

import maya.utils

_parent = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
if _parent not in sys.path:
    sys.path.insert(0, _parent)

import coreline  # noqa: E402

maya.utils.executeDeferred(coreline.install_shelf)
