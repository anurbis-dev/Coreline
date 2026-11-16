"""The Blender add-on still imports the shared client. No Blender required."""

import importlib.util
import inspect
import os
import sys
import unittest

_ADDON = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", "cuetrack"))
_COMMON = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", "..", "common", "client.py"))


class AddonImportTest(unittest.TestCase):
    def test_addon_reexports_the_shared_client(self):
        wrapper = os.path.join(_ADDON, "client.py")
        with open(wrapper, encoding="utf-8") as fh:
            text = fh.read()
        self.assertNotIn("urllib.request", text)
        self.assertNotIn("urlopen", text)

        sys.path.insert(0, _ADDON)
        sys.modules.pop("client", None)
        sys.modules.pop("cuetrack_common_client", None)
        try:
            import client as addon_client
            self.assertTrue(os.path.samefile(inspect.getfile(addon_client.AgentClient), _COMMON))
            self.assertTrue(callable(addon_client.current_task))
            self.assertTrue(callable(addon_client.changed_record))
            self.assertTrue(callable(addon_client.context_task))
        finally:
            sys.path.remove(_ADDON)
            sys.modules.pop("client", None)

    def test_addon_adds_common_from_its_own_file(self):
        init = os.path.join(_ADDON, "__init__.py")
        with open(init, encoding="utf-8") as fh:
            text = fh.read()
        needle = 'os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common")'
        self.assertIn(needle, text)
        self.assertIn("sys.path.insert", text)
        derived = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(init)), "..", "..", "common"))
        self.assertTrue(os.path.samefile(derived, os.path.dirname(_COMMON)))

    def test_addon_and_actions_share_one_client(self):
        common_dir = os.path.dirname(_COMMON)
        sys.path.insert(0, common_dir)
        for name in ("client", "cuetrack_common_client", "actions", "cuetrack.client"):
            sys.modules.pop(name, None)
        spec = importlib.util.spec_from_file_location("cuetrack.client", os.path.join(_ADDON, "client.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules["cuetrack.client"] = module
        try:
            spec.loader.exec_module(module)
            import actions
            self.assertIs(actions.AgentError, module.AgentError)
            self.assertIs(actions.context_task, module.context_task)
            self.assertTrue(os.path.samefile(inspect.getfile(module.AgentClient), _COMMON))
        finally:
            if common_dir in sys.path:
                sys.path.remove(common_dir)
            for name in ("client", "cuetrack_common_client", "actions", "cuetrack.client"):
                sys.modules.pop(name, None)
