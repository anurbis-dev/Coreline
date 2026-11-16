"""Re-export of the shared agent client.

HTTP lives in integrations/common/client.py. This module keeps
`from .client import ...` working inside the Blender add-on, and the
check_client launcher, which imports this file as `client`.
"""

import importlib.util
import os
import sys

_COMMON_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
_COMMON_FILE = os.path.join(_COMMON_DIR, "client.py")
_MOD_NAME = "cuetrack_common_client"


def _load():
    loaded = sys.modules.get(_MOD_NAME)
    loaded_file = getattr(loaded, "__file__", None) if loaded is not None else None
    if loaded_file and os.path.abspath(loaded_file) == os.path.abspath(_COMMON_FILE):
        return loaded
    if not os.path.isfile(_COMMON_FILE):
        raise ImportError("shared Cuetrack client is not at %s" % _COMMON_FILE)
    spec = importlib.util.spec_from_file_location(_MOD_NAME, _COMMON_FILE)
    if spec is None or spec.loader is None:
        raise ImportError("cannot load %s" % _COMMON_FILE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[_MOD_NAME] = module
    spec.loader.exec_module(module)
    return module


def _shared():
    # This file is `client` only when a script put the add-on folder on sys.path
    # (check_client). The add-on imports it as cuetrack.client, with common/ already
    # on sys.path, so `import client` is the one shared module actions use too.
    if __name__ != "client":
        if _COMMON_DIR not in sys.path:
            sys.path.insert(0, _COMMON_DIR)
        import client as shared
        shared_file = os.path.abspath(getattr(shared, "__file__", "") or "")
        if shared_file == os.path.abspath(_COMMON_FILE):
            return shared
    return _load()


_common = _shared()

AgentClient = _common.AgentClient
AgentError = _common.AgentError
changed_record = _common.changed_record
context_task = _common.context_task
current_task = _common.current_task
discover = _common.discover
