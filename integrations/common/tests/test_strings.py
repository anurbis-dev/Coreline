"""The integrations' string table. Run: python -m unittest discover -s integrations/common/tests"""

import os
import re
import sys
import unittest

_COMMON = os.path.normpath(os.path.join(os.path.dirname(__file__), ".."))
_INTEGRATIONS = os.path.dirname(_COMMON)
sys.path.insert(0, _COMMON)

from cuetrack_common.strings import STRINGS, text  # noqa: E402

# Every Python file that shows text to an artist.
_SOURCES = [
    "common/cuetrack_common/actions.py",
    "common/cuetrack_common/client.py",
    "blender/cuetrack/__init__.py",
    "maya/cuetrack/__init__.py",
    "houdini/cuetrack/__init__.py",
    "substance_painter/cuetrack.py",
    "substance_designer/cuetrack.py",
]
_PATTERNS = [
    re.compile(r'\btext\(\s*"([^"]+)"'),
    re.compile(r'\b_result\(\s*(?:True|False)\s*,\s*"([^"]+)"'),
    re.compile(r'timeout_code="([^"]+)"'),
]


class StringsTest(unittest.TestCase):
    def test_text_fills_placeholders_and_shows_unknown_ids(self):
        self.assertEqual(text("save.done", version=3, path="/p/a.hip"), "Saved version 3: /p/a.hip")
        self.assertEqual(text("open.done"), "Opened {path}")
        self.assertEqual(text("no.such.key"), "no.such.key")

    def test_every_string_id_the_python_hosts_use_exists(self):
        used = set()
        for name in _SOURCES:
            with open(os.path.join(_INTEGRATIONS, name), encoding="utf-8") as fh:
                source = fh.read()
            for pattern in _PATTERNS:
                used.update(pattern.findall(source))
        self.assertGreater(len(used), 20)
        self.assertEqual(sorted(key for key in used if key not in STRINGS), [])

    def test_values_are_plain_strings(self):
        for key, value in STRINGS.items():
            self.assertIsInstance(value, str, key)
            self.assertTrue(value, key)
