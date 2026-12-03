"""Deck's Blender startup script (ADR-0052) enables the add-on once, from its own folder. No Blender required."""

import importlib.util
import os
import sys
import unittest

_SCRIPT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "deck_startup.py"))


def _load_script():
    spec = importlib.util.spec_from_file_location("deck_startup_under_test", _SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeAddonUtils(object):
    def __init__(self, loaded=False):
        self.loaded = loaded
        self.enabled = []

    def check(self, name):
        return (self.loaded, self.loaded)

    def enable(self, name, default_set=True, persistent=False):
        self.enabled.append((name, default_set, persistent))
        return object()


class DeckStartupTest(unittest.TestCase):
    def setUp(self):
        self.path = list(sys.path)

    def tearDown(self):
        sys.path[:] = self.path

    def test_enables_the_addon_from_its_folder_without_touching_preferences(self):
        script = _load_script()
        utils = FakeAddonUtils()
        self.assertTrue(script.load(utils))
        self.assertEqual(utils.enabled, [("coreline", False, True)])
        folder = script.addon_folder()
        self.assertEqual(sys.path[0], folder)
        self.assertTrue(os.path.isfile(os.path.join(folder, "coreline", "__init__.py")))

    def test_an_addon_already_loaded_wins(self):
        script = _load_script()
        utils = FakeAddonUtils(loaded=True)
        self.assertFalse(script.load(utils))
        self.assertEqual(utils.enabled, [])


if __name__ == "__main__":
    unittest.main()
