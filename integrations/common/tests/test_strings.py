"""The integrations' string table. Run: python -m unittest discover -s integrations/common/tests"""

import os
import re
import sys
import unittest

_COMMON = os.path.normpath(os.path.join(os.path.dirname(__file__), ".."))
_INTEGRATIONS = os.path.dirname(_COMMON)
sys.path.insert(0, _COMMON)

from coreline_common import strings  # noqa: E402
from coreline_common.actions import choose_language, status_choices  # noqa: E402
from coreline_common.client import AgentClient  # noqa: E402
from coreline_common.strings import CATALOGS, LANGUAGES, STRINGS, normalize, resolve, set_language, text  # noqa: E402
from support import FakeAgent  # noqa: E402

# Every Python file that shows text to an artist.
_SOURCES = [
    "common/coreline_common/actions.py",
    "common/coreline_common/client.py",
    "blender/coreline/__init__.py",
    "maya/coreline/__init__.py",
    "houdini/coreline/__init__.py",
    "substance_painter/coreline.py",
    "substance_designer/coreline.py",
]
_PATTERNS = [
    re.compile(r'\btext\(\s*"([^"]+)"'),
    re.compile(r'\b_result\(\s*(?:True|False)\s*,\s*"([^"]+)"'),
    re.compile(r'timeout_code="([^"]+)"'),
]


_PLURAL_FORMS = {"en": {"one", "other"}, "ru": {"one", "few", "many", "other"}}


def _placeholders(value):
    forms = value.values() if isinstance(value, dict) else [value]
    return {name for form in forms for name in re.findall(r"\{(\w+)\}", form)}


class StringsTest(unittest.TestCase):
    def tearDown(self):
        set_language("en")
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

    def test_values_are_strings_or_plural_forms(self):
        for code, catalog in CATALOGS.items():
            for key, value in catalog.items():
                if isinstance(value, dict):
                    self.assertEqual(set(value), _PLURAL_FORMS[code], "%s %s" % (code, key))
                    values = list(value.values())
                else:
                    values = [value]
                for form in values:
                    self.assertIsInstance(form, str, "%s %s" % (code, key))
                    self.assertTrue(form.strip(), "%s %s" % (code, key))

    def test_every_catalog_has_the_english_keys_and_placeholders(self):
        self.assertEqual(LANGUAGES[0], "en")
        for code in LANGUAGES[1:]:
            catalog = CATALOGS[code]
            self.assertEqual(sorted(set(STRINGS) - set(catalog)), [], "missing in %s" % code)
            self.assertEqual(sorted(set(catalog) - set(STRINGS)), [], "extra in %s" % code)
            for key, value in catalog.items():
                # Russian "one" also covers 21, 31, ...: every form keeps every placeholder.
                forms = value.values() if isinstance(value, dict) else [value]
                for form in forms:
                    self.assertEqual(_placeholders(form), _placeholders(STRINGS[key]), "%s %s" % (code, key))
                self.assertEqual(isinstance(value, dict), isinstance(STRINGS[key], dict), "%s %s plural" % (code, key))

    def test_the_language_list_matches_the_shared_package(self):
        source = os.path.join(_INTEGRATIONS, "..", "packages", "shared", "src", "accounts.ts")
        with open(source, encoding="utf-8") as fh:
            match = re.search(r"UI_LANGUAGES = \[([^\]]*)\]", fh.read())
        self.assertEqual(tuple(re.findall(r'"(\w+)"', match.group(1))), LANGUAGES)

    def test_russian_text_plurals_and_english_fallback(self):
        set_language("ru")
        self.assertEqual(strings.language(), "ru")
        self.assertEqual(text("save.done", version=3, path="/p/a.blend"), "Сохранена версия 3: /p/a.blend")
        self.assertEqual([text("tasks.listed", count=n) for n in (1, 2, 5, 11, 21, 22, 112)], ["1 задача", "2 задачи", "5 задач", "11 задач", "21 задача", "22 задачи", "112 задач"])
        self.assertEqual(text("no.such.key"), "no.such.key")
        saved = CATALOGS["ru"].pop("open.done")
        try:
            self.assertEqual(text("open.done", path="/a"), "Opened /a", "a missing key falls back to English")
        finally:
            CATALOGS["ru"]["open.done"] = saved
        set_language("en")
        self.assertEqual([text("tasks.listed", count=n) for n in (0, 1, 2)], ["0 tasks", "1 task", "2 tasks"])
        self.assertEqual(text("tasks.listed"), "{count} tasks", "no count: the other form")

    def test_locale_tags_and_the_choice_order(self):
        for tag in ("ru", "ru_RU", "ru-RU", "ru_RU.UTF-8", "Russian_Russia", "RU"):
            self.assertEqual(normalize(tag), "ru", tag)
        for tag in ("en_US", "English_United States", "en-GB"):
            self.assertEqual(normalize(tag), "en", tag)
        for tag in (None, "", "ja_JP", "C", 7):
            self.assertIsNone(normalize(tag), tag)
        self.assertEqual(resolve("ru", "en_US"), "ru", "the account wins")
        self.assertEqual(resolve("en", "ru_RU"), "en", "an English account stays English in a Russian host")
        self.assertEqual(resolve(None, "ru_RU"), "ru", "no account language: the host's")
        self.assertEqual(resolve("fr", "ru_RU"), "ru", "a language we do not ship counts as none")
        self.assertEqual(resolve(None, "ja_JP"), "en")
        self.assertEqual(resolve(), "en")
        self.assertEqual(set_language("xx"), "en")

    def test_choose_language_asks_the_agent_then_falls_back_to_the_host(self):
        answers = {"/language": (200, {"language": "ru"})}
        agent = FakeAgent(lambda method, path, body: answers.get(path, (404, {"error": "not found"})))
        try:
            client = agent.client()
            self.assertEqual(choose_language(client, "en_US"), "ru")
            self.assertEqual(strings.language(), "ru")
            self.assertEqual(text("hand_in.done"), "Статус обновлён")
            answers["/language"] = (200, {"language": None})
            self.assertEqual(choose_language(client, "en_US"), "en", "no account language: the host's")
            self.assertEqual(choose_language(client, "ru_RU"), "ru")
            answers.pop("/language")
            self.assertEqual(choose_language(client, "ru_RU"), "ru", "an agent without /language: the host's")
            self.assertEqual(choose_language(client, None), "en")
            self.assertEqual([seen[1] for seen in agent.seen], ["/language"] * 5)
        finally:
            agent.close()
        unreachable = AgentClient(url="http://127.0.0.1:9", token="t", timeout=1)
        self.assertEqual(choose_language(unreachable, "ru_RU"), "ru")
        self.assertIn("Агент Coreline недоступен", _unreachable_message(unreachable))

    def test_status_labels_are_asked_for_in_the_panel_language(self):
        meta = {"fields": [{"key": "status", "type": "status", "statuses": [{"key": "ip", "label": "В работе", "color": ""}]}]}
        agent = FakeAgent(lambda method, path, body: (200, meta))
        try:
            set_language("ru")
            result = status_choices(agent.client(), "task")
            self.assertEqual(result["statuses"][0]["label"], "В работе")
            self.assertEqual(agent.seen[-1][1], "/meta/task?language=ru")
            self.assertEqual(agent.client().meta("task")["fields"][0]["key"], "status")
            self.assertEqual(agent.seen[-1][1], "/meta/task", "without a language: as before")
        finally:
            agent.close()


def _unreachable_message(client):
    from coreline_common.client import AgentError

    try:
        client.status()
    except AgentError as error:
        return str(error)
    return ""
