"""Old name of coreline.py (ADR-0035), for one transition period.

A Painter startup link made before the rename points at this file; it loads the
Coreline dock. Point the link at coreline.py instead; this file will be removed.
"""

import os
import sys

# This folder, found through the startup symlink, so `coreline` is the module next to this file.
_here = os.path.dirname(os.path.realpath(os.path.abspath(__file__)))
if _here not in sys.path:
    sys.path.append(_here)

from coreline import close_plugin, start_plugin  # noqa: E402,F401
