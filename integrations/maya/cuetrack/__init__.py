"""Old name of the `coreline` package (ADR-0035), for one transition period.

Shelf buttons made before the rename run `import cuetrack; cuetrack.show()`. Point
MAYA_SCRIPT_PATH at integrations/maya/coreline; this folder will be removed.
"""

import os
import sys

_parent = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
if _parent not in sys.path:
    sys.path.insert(0, _parent)

from coreline import install_shelf, show, startup  # noqa: E402,F401
