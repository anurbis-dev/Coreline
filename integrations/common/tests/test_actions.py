"""Shared panel actions. Run: python -m unittest discover -s integrations/common/tests"""

import os
import sys
import unittest

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.append(os.path.dirname(__file__))

from actions import Selection, hand_in, list_tasks, open_task, publish, save_version, status_choices, use_task  # noqa: E402
from host import Host  # noqa: E402
from support import FakeAgent  # noqa: E402

_ENV = ("CUETRACK_AGENT_URL", "CUETRACK_AGENT_TOKEN", "CUETRACK_TASK_TYPE", "CUETRACK_TASK_ID")


class FakeHost:
    def __init__(self, path=None, app_key="houdini", ext="hip", work_template="asset_work", publish_template="asset_publish"):
        self.app_key = app_key
        self.ext = ext
        self.work_template = work_template
        self.publish_template = publish_template
        self.path = path
        self.opened = []
        self.saves = 0
        self.saved_as = []

    def current_path(self):
        return self.path

    def open_file(self, path):
        self.opened.append(path)
        self.path = path

    def save(self):
        self.saves += 1

    def save_as(self, path):
        self.saved_as.append(path)
        self.path = path


class ActionsTest(unittest.TestCase):
    def setUp(self):
        self._saved = {key: os.environ.get(key) for key in _ENV}
        for key in _ENV:
            os.environ.pop(key, None)
        self.selection = Selection()
        self.host = FakeHost()
        self.assertIsInstance(self.host, Host)

    def tearDown(self):
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _agent(self, responder):
        agent = FakeAgent(responder)
        self.addCleanup(agent.close)
        return agent

    def test_list_tasks_maps_cache_records(self):
        def respond(method, path, body):
            return 200, {"type": "task", "records": [{
                "type": "task",
                "id": 7,
                "version": 2,
                "fields": {"name": "Layout", "status": "ip", "due": "2026-12-01", "assignees": []},
            }]}
        agent = self._agent(respond)
        result = list_tasks(agent.client())
        self.assertEqual(agent.seen[0][:2], ("GET", "/views/my_tasks"))
        self.assertTrue(result["ok"])
        self.assertIsNone(result["path"])
        self.assertEqual(result["tasks"], [{
            "type": "task",
            "id": 7,
            "version": 2,
            "name": "Layout",
            "status": "ip",
            "due": "2026-12-01",
        }])

    def test_list_tasks_failure_message(self):
        agent = self._agent(lambda method, path, body: (500, {"error": "cache locked"}))
        result = list_tasks(agent.client())
        self.assertFalse(result["ok"])
        self.assertIn("cache locked", result["message"])
        self.assertEqual(result["tasks"], [])

    def test_use_task_puts_context_and_later_actions_ignore_env(self):
        os.environ["CUETRACK_TASK_TYPE"] = "task"
        os.environ["CUETRACK_TASK_ID"] = "1"
        def respond(method, path, body):
            if path == "/context":
                return 200, body
            return 200, {"path": "/p/chosen_v003.hip", "version": 3, "template": body["template"]}
        agent = self._agent(respond)
        client = agent.client()
        used = use_task(client, self.selection, "shot", 99)
        self.assertTrue(used["ok"])
        self.assertEqual(agent.seen[0], ("PUT", "/context", "tok", {"type": "shot", "id": 99}))
        saved = save_version(client, self.host, self.selection)
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["path"], "/p/chosen_v003.hip")
        self.assertEqual(self.host.saved_as, ["/p/chosen_v003.hip"])
        work = agent.seen[1][3]
        self.assertEqual(work["id"], 99)
        self.assertNotIn("latest", work)
        self.assertEqual(work["template"], "asset_work")
        self.assertEqual(work["values"], {"app": "houdini", "ext": "hip"})
        self.assertEqual([call[1] for call in agent.seen], ["/context", "/workfile"])

    def test_open_when_the_work_file_exists_and_when_it_does_not(self):
        calls = {"n": 0}
        def respond(method, path, body):
            if path == "/context":
                return 200, body
            calls["n"] += 1
            if calls["n"] == 1:
                return 200, {"exists": False}
            return 200, {"path": "/p/sh010_v002.hip", "version": 2, "exists": True}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        missing = open_task(client, self.host, self.selection)
        self.assertFalse(missing["ok"])
        self.assertIn("No work file", missing["message"])
        self.assertEqual(self.host.opened, [])
        self.assertIsNone(missing["path"])
        first = agent.seen[1][3]
        self.assertTrue(first["latest"] is True)
        self.assertEqual(first["template"], "asset_work")
        self.assertEqual(first["values"], {"app": "houdini", "ext": "hip"})
        opened = open_task(client, self.host, self.selection)
        self.assertTrue(opened["ok"])
        self.assertEqual(opened["path"], "/p/sh010_v002.hip")
        self.assertEqual(self.host.opened, ["/p/sh010_v002.hip"])
        self.assertTrue(agent.seen[2][3]["latest"] is True)

    def test_publish_saves_first_with_and_without_description(self):
        def respond(method, path, body):
            if path == "/context":
                return 200, body
            return 201, {"plan": {"version": 2, "path": "/p/pub_v002.hip"}, "record": {"type": "task", "id": 4}, "files": []}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        self.host.path = "/p/current.hip"
        without = publish(client, self.host, self.selection)
        self.assertTrue(without["ok"])
        self.assertEqual(without["path"], "/p/pub_v002.hip")
        posted = agent.seen[-1]
        self.assertEqual(posted[1], "/publish")
        self.assertGreaterEqual(self.host.saves, 1)
        self.assertEqual(posted[3]["file"], "/p/current.hip")
        self.assertEqual(posted[3]["template"], "asset_publish")
        self.assertEqual(posted[3]["values"], {"app": "houdini", "ext": "hip"})
        self.assertNotIn("description", posted[3])
        with_note = publish(client, self.host, self.selection, description="first look")
        self.assertTrue(with_note["ok"])
        self.assertEqual(agent.seen[-1][3]["description"], "first look")
        self.assertEqual(self.host.saves, 2)

    def test_publish_without_a_path_does_not_post(self):
        def respond(method, path, body):
            if path == "/context":
                return 200, body
            return 500, {"error": "publish was called"}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        result = publish(client, self.host, self.selection, description="nope")
        self.assertFalse(result["ok"])
        self.assertIn("Save the scene first", result["message"])
        self.assertEqual(self.host.saves, 1)
        self.assertEqual([call[1] for call in agent.seen], ["/context"])

    def test_hand_in_sends_the_picked_status_key(self):
        def respond(method, path, body):
            if path == "/context":
                return 200, body
            if path.startswith("/records/"):
                return 200, {"type": "task", "id": 4, "version": 3, "fields": {"name": "Layout", "status": "ip"}}
            return 200, {"type": "task", "id": 4, "version": 4, "fields": body["fields"]}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        result = hand_in(client, self.selection, "picked_custom")
        self.assertTrue(result["ok"])
        posted = agent.seen[-1][3]
        self.assertEqual(posted, {"type": "task", "id": 4, "version": 3, "fields": {"status": "picked_custom"}})
        encoded = str(posted)
        self.assertNotIn("rev", encoded)
        self.assertNotIn("fin", encoded)

    def test_actions_do_not_name_fixed_status_keys(self):
        path = os.path.join(os.path.dirname(__file__), "..", "actions.py")
        with open(path, encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn('"rev"', source)
        self.assertNotIn("'rev'", source)
        self.assertNotIn('"fin"', source)
        self.assertNotIn("'fin'", source)
        self.assertNotIn("CUETRACK_", source)
        self.assertNotIn("os.environ", source)

    def test_status_choices_keeps_the_meta_list_and_prefers_the_status_field(self):
        kept = [
            {"key": "ip", "label": "In progress", "color": "#3399ff"},
            {"key": "old", "label": "Retired", "color": "#111111"},
        ]
        def respond(method, path, body):
            self.assertEqual((method, path), ("GET", "/meta/task"))
            return 200, {"key": "task", "fields": [
                {"key": "name", "label": "Name", "type": "text"},
                {"key": "review", "label": "Review", "type": "status", "statuses": [{"key": "no", "label": "No", "color": "#000"}]},
                {"key": "status", "label": "Status", "type": "status", "statuses": kept},
            ]}
        agent = self._agent(respond)
        result = status_choices(agent.client(), "task")
        self.assertTrue(result["ok"])
        self.assertEqual(result["statuses"], kept)

    def test_status_choices_uses_the_first_status_field_when_none_is_named_status(self):
        first = [{"key": "a", "label": "A", "color": "#fff"}]
        def respond(method, path, body):
            return 200, {"key": "task", "fields": [
                {"key": "name", "label": "Name", "type": "text"},
                {"key": "review", "label": "Review", "type": "status", "statuses": first},
                {"key": "other", "label": "Other", "type": "status", "statuses": [{"key": "b", "label": "B", "color": "#000"}]},
            ]}
        agent = self._agent(respond)
        result = status_choices(agent.client(), "task")
        self.assertEqual(result["statuses"], first)

    def test_initial_selection_reads_env_once_then_keeps_the_choice(self):
        os.environ["CUETRACK_TASK_TYPE"] = "task"
        os.environ["CUETRACK_TASK_ID"] = "1"
        def respond(method, path, body):
            if path == "/context":
                return 500, {"error": "context was read after the environment selection"}
            return 200, {"path": "/p/v%03d.hip" % body["id"], "version": body["id"], "template": body["template"]}
        agent = self._agent(respond)
        client = agent.client()
        first = save_version(client, self.host, self.selection)
        self.assertEqual(first["path"], "/p/v001.hip")
        os.environ["CUETRACK_TASK_ID"] = "2"
        second = save_version(client, self.host, self.selection)
        self.assertEqual(second["path"], "/p/v001.hip")
        self.assertEqual([call[3]["id"] for call in agent.seen], [1, 1])

    def test_initial_selection_uses_context_once_when_env_is_absent(self):
        def respond(method, path, body):
            if path == "/context":
                self.assertEqual(method, "GET")
                return 200, {"type": "task", "id": 4}
            return 200, {"path": "/p/from-context.hip", "version": 1, "template": body["template"]}
        agent = self._agent(respond)
        client = agent.client()
        save_version(client, self.host, self.selection)
        save_version(client, self.host, self.selection)
        context_calls = [call for call in agent.seen if call[1] == "/context"]
        self.assertEqual(len(context_calls), 1)
        self.assertEqual(agent.seen[-1][3]["id"], 4)
