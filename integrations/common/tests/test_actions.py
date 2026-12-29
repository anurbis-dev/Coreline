"""Shared panel actions. Run: python -m unittest discover -s integrations/common/tests"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.append(os.path.dirname(__file__))

from coreline_common.actions import (  # noqa: E402
    Selection,
    active_task,
    hand_in,
    link_type,
    list_tasks,
    open_task,
    publish,
    save_version,
    status_choices,
    templates_for,
    use_task,
)
from coreline_common.host import Host  # noqa: E402
from support import FakeAgent  # noqa: E402

_ENV = ("CORELINE_AGENT_URL", "CORELINE_AGENT_TOKEN", "CORELINE_TASK_TYPE", "CORELINE_TASK_ID", "CUETRACK_AGENT_URL", "CUETRACK_AGENT_TOKEN", "CUETRACK_TASK_TYPE", "CUETRACK_TASK_ID")


def _never_exists(path):
    return False


class FakeHost:
    def __init__(self, path=None, app_key="houdini", ext="hip", work_template="{link}_work", publish_template="{link}_publish", default_link="shot"):
        self.app_key = app_key
        self.ext = ext
        self.work_template = work_template
        self.publish_template = publish_template
        self.link_types = ("shot", "asset")
        self.default_link = default_link
        self.path = path
        self.dirty = False
        self.opened = []
        self.saves = 0
        self.saved_as = []

    def current_path(self):
        return self.path

    def has_unsaved_changes(self):
        return self.dirty

    def open_file(self, path):
        self.opened.append(path)
        self.path = path

    def save(self):
        self.saves += 1

    def save_as(self, path):
        self.saved_as.append(path)
        self.path = path


def _task_record(record_id, link="asset", name="Layout"):
    fields = {"name": name, "status": "ip", "step": {"type": "step", "id": 1}}
    if link:
        fields["entity"] = {"type": link, "id": 30}
    return {"type": "task", "id": record_id, "version": 3, "fields": fields}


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

    def _agent(self, responder, link="asset"):
        """FakeAgent that answers /context with the body and /records with an asset-linked task."""
        def respond(method, path, body):
            if path == "/context" and method == "PUT":
                return 200, body
            if path.startswith("/records/task/"):
                return 200, _task_record(int(path.rsplit("/", 1)[1]), link)
            return responder(method, path, body)
        agent = FakeAgent(respond)
        self.addCleanup(agent.close)
        return agent

    def _paths(self, agent):
        return [call[1] for call in agent.seen]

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
        self.assertEqual(result["code"], "tasks.listed")
        self.assertEqual(result["message"], "1 task")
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
        self.assertEqual(result["code"], "error.http")
        self.assertIn("cache locked", result["message"])
        self.assertEqual(result["tasks"], [])

    def test_use_task_puts_context_and_later_actions_ignore_env(self):
        os.environ["CORELINE_TASK_TYPE"] = "task"
        os.environ["CORELINE_TASK_ID"] = "1"
        agent = self._agent(lambda method, path, body: (200, {"path": "/p/chosen_v003.hip", "version": 3, "template": body["template"]}))
        client = agent.client()
        used = use_task(client, self.selection, "task", 99)
        self.assertTrue(used["ok"])
        self.assertEqual(used["message"], "Using task 99")
        self.assertEqual(agent.seen[0], ("PUT", "/context", "tok", {"type": "task", "id": 99}))
        saved = save_version(client, self.host, self.selection, exists=_never_exists)
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["message"], "Saved version 3: /p/chosen_v003.hip")
        self.assertEqual(saved["path"], "/p/chosen_v003.hip")
        self.assertEqual(self.host.saved_as, ["/p/chosen_v003.hip"])
        work = agent.seen[-1][3]
        self.assertEqual(work["id"], 99)
        self.assertNotIn("latest", work)
        self.assertEqual(work["template"], "asset_work")
        self.assertEqual(work["values"], {"app": "houdini", "ext": "hip"})
        self.assertEqual(self._paths(agent), ["/context", "/records/task/99", "/workfile"])

    def test_save_version_does_not_overwrite_an_existing_file(self):
        with tempfile.TemporaryDirectory() as directory:
            taken = os.path.join(directory, "sh010_v004.hip")
            with open(taken, "w", encoding="utf-8") as fh:
                fh.write("someone else's version 4")
            agent = self._agent(lambda method, path, body: (200, {"path": taken, "version": 4}))
            client = agent.client()
            use_task(client, self.selection, "task", 4)
            result = save_version(client, self.host, self.selection)
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "save.exists")
            self.assertIn("Press Save version again", result["message"])
            self.assertEqual(self.host.saved_as, [])
            with open(taken, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "someone else's version 4")

    def test_open_refuses_while_the_scene_has_unsaved_changes(self):
        agent = self._agent(lambda method, path, body: (500, {"error": "workfile was called"}))
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        self.host.dirty = True
        result = open_task(client, self.host, self.selection)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "open.unsaved")
        self.assertIn("Save or discard your changes first", result["message"])
        self.assertEqual(self.host.opened, [])
        self.assertEqual(self._paths(agent), ["/context"])

    def test_open_when_the_work_file_exists_and_when_it_does_not(self):
        calls = {"n": 0}
        def respond(method, path, body):
            calls["n"] += 1
            if calls["n"] == 1:
                return 200, {"exists": False}
            return 200, {"path": "/p/sh010_v002.hip", "version": 2, "exists": True}
        agent = self._agent(respond, link="shot")
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        missing = open_task(client, self.host, self.selection)
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["code"], "open.none")
        self.assertEqual(self.host.opened, [])
        self.assertIsNone(missing["path"])
        first = agent.seen[2][3]
        self.assertTrue(first["latest"] is True)
        self.assertEqual(first["template"], "shot_work")
        self.assertEqual(first["values"], {"app": "houdini", "ext": "hip"})
        opened = open_task(client, self.host, self.selection)
        self.assertTrue(opened["ok"])
        self.assertEqual(opened["path"], "/p/sh010_v002.hip")
        self.assertEqual(self.host.opened, ["/p/sh010_v002.hip"])
        self.assertTrue(agent.seen[-1][3]["latest"] is True)

    def test_publish_saves_first_with_and_without_description(self):
        agent = self._agent(lambda method, path, body: (201, {"plan": {"version": 2, "path": "/p/pub_v002.hip"}, "record": {"type": "task", "id": 4}, "files": []}))
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        self.host.path = "/p/current.hip"
        without = publish(client, self.host, self.selection)
        self.assertTrue(without["ok"])
        self.assertEqual(without["message"], "Published version 2")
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

    def test_publish_uses_the_extension_of_the_open_file(self):
        agent = self._agent(lambda method, path, body: (201, {"plan": {"version": 1, "path": "/p/pub_v001.tif"}}))
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        host = FakeHost(path="/p/paint/matte_v003.TIF", app_key="photoshop", ext="psd")
        result = publish(client, host, self.selection)
        self.assertTrue(result["ok"])
        self.assertEqual(agent.seen[-1][3]["values"], {"app": "photoshop", "ext": "tif"})

    def test_publish_without_a_path_does_not_post(self):
        agent = self._agent(lambda method, path, body: (500, {"error": "publish was called"}))
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        result = publish(client, self.host, self.selection, description="nope")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "publish.no_path")
        self.assertIn("Save the scene first", result["message"])
        self.assertEqual(self.host.saves, 1)
        self.assertNotIn("/publish", self._paths(agent))

    def test_actions_without_a_task_say_so(self):
        agent = self._agent(lambda method, path, body: (200, {"type": None, "id": None}))
        client = agent.client()
        for result in (
            open_task(client, self.host, self.selection),
            save_version(client, self.host, self.selection),
            publish(client, self.host, self.selection),
            hand_in(client, self.selection, "status", "rev"),
        ):
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "task.none")
        self.assertEqual(self.host.saves, 0)

    def test_hand_in_writes_the_field_status_choices_returned(self):
        def respond(method, path, body):
            if path == "/meta/task?language=en":
                return 200, {"key": "task", "fields": [
                    {"key": "name", "label": "Name", "type": "text"},
                    {"key": "task_state", "label": "State", "type": "status", "statuses": [{"key": "picked_custom", "label": "Done", "color": "#0f0"}]},
                ]}
            return 200, {"type": "task", "id": 4, "version": 4, "fields": body["fields"]}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        choices = status_choices(client, "task")
        self.assertEqual(choices["field"], "task_state")
        result = hand_in(client, self.selection, choices["field"], "picked_custom")
        self.assertTrue(result["ok"])
        self.assertEqual(result["message"], "Status updated")
        posted = agent.seen[-1][3]
        self.assertEqual(posted, {"type": "task", "id": 4, "version": 3, "fields": {"task_state": "picked_custom"}})

    def test_hand_in_needs_a_status_and_a_field(self):
        agent = self._agent(lambda method, path, body: (500, {"error": "called"}))
        client = agent.client()
        self.assertEqual(hand_in(client, self.selection, "status", "")["code"], "hand_in.pick")
        self.assertEqual(hand_in(client, self.selection, None, "ip")["code"], "hand_in.no_field")
        self.assertEqual(agent.seen, [])

    def test_actions_do_not_name_fixed_status_keys(self):
        path = os.path.join(os.path.dirname(__file__), "..", "coreline_common", "actions.py")
        with open(path, encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn('"rev"', source)
        self.assertNotIn("'rev'", source)
        self.assertNotIn('"fin"', source)
        self.assertNotIn("'fin'", source)
        self.assertNotIn("CORELINE_", source)
        self.assertNotIn("os.environ", source)

    def test_status_choices_keeps_the_meta_list_and_prefers_the_status_field(self):
        kept = [
            {"key": "ip", "label": "In progress", "color": "#3399ff"},
            {"key": "old", "label": "Retired", "color": "#111111"},
        ]
        def respond(method, path, body):
            self.assertEqual((method, path), ("GET", "/meta/task?language=en"))
            return 200, {"key": "task", "fields": [
                {"key": "name", "label": "Name", "type": "text"},
                {"key": "review", "label": "Review", "type": "status", "statuses": [{"key": "no", "label": "No", "color": "#000"}]},
                {"key": "status", "label": "Status", "type": "status", "statuses": kept},
            ]}
        agent = self._agent(respond)
        result = status_choices(agent.client(), "task")
        self.assertTrue(result["ok"])
        self.assertEqual(result["field"], "status")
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
        self.assertEqual(result["field"], "review")
        self.assertEqual(result["statuses"], first)

    def test_status_choices_without_a_status_field(self):
        agent = self._agent(lambda method, path, body: (200, {"key": "task", "fields": [{"key": "name", "type": "text"}]}))
        result = status_choices(agent.client(), "task")
        self.assertFalse(result["ok"])
        self.assertIsNone(result["field"])
        self.assertEqual(result["code"], "hand_in.no_field")

    def test_active_task_shows_the_used_task_and_its_statuses(self):
        statuses = [{"key": "ip", "label": "In progress", "color": "#39f"}]
        def respond(method, path, body):
            self.assertEqual(path, "/meta/task?language=en")
            return 200, {"key": "task", "fields": [{"key": "status", "type": "status", "statuses": statuses}]}
        agent = self._agent(respond)
        client = agent.client()
        use_task(client, self.selection, "task", 4)
        shown = active_task(client, self.selection)
        self.assertTrue(shown["ok"])
        self.assertEqual(shown["task"], ("task", 4))
        self.assertEqual(shown["label"], "Layout (task 4)")
        self.assertEqual(shown["message"], "Active task: Layout (task 4)")
        self.assertEqual(shown["field"], "status")
        self.assertEqual(shown["statuses"], statuses)
        self.assertEqual(shown["status_message"], "")

    def test_active_task_without_a_task(self):
        agent = self._agent(lambda method, path, body: (200, {"type": None, "id": None}))
        shown = active_task(agent.client(), self.selection)
        self.assertFalse(shown["ok"])
        self.assertEqual(shown["code"], "task.none")
        self.assertIsNone(shown["task"])
        self.assertEqual(shown["statuses"], [])
        self.assertEqual(self._paths(agent), ["/context"])

    def test_active_task_when_the_record_is_not_in_the_cache(self):
        def respond(method, path, body):
            if path.startswith("/records/"):
                return 404, {"error": "not found"}
            return 200, {"key": "shot", "fields": []}
        agent = FakeAgent(respond)
        self.addCleanup(agent.close)
        self.selection.choose("shot", 12)
        shown = active_task(agent.client(), self.selection)
        self.assertTrue(shown["ok"])
        self.assertEqual(shown["label"], "shot 12")
        self.assertEqual(shown["code"], "label.active_task")
        self.assertEqual(shown["status_message"], "No status field on this type")

    def test_templates_follow_the_task_link(self):
        host = FakeHost()
        self.assertEqual(templates_for(host, _task_record(1, "asset")), ("asset_work", "asset_publish"))
        self.assertEqual(templates_for(host, _task_record(1, "shot")), ("shot_work", "shot_publish"))
        # A task with no shot or asset link, or a record the agent could not read: the host default.
        self.assertEqual(templates_for(host, _task_record(1, None)), ("shot_work", "shot_publish"))
        self.assertEqual(templates_for(FakeHost(default_link="asset"), {}), ("asset_work", "asset_publish"))
        # A shot itself is the active record.
        self.assertEqual(templates_for(host, {"type": "shot", "id": 3, "fields": {}}), ("shot_work", "shot_publish"))
        # A template without {link} is a fixed seat preference.
        fixed = FakeHost(work_template="layout_work", publish_template="layout_publish")
        self.assertEqual(templates_for(fixed, _task_record(1, "asset")), ("layout_work", "layout_publish"))

    def test_link_type_prefers_the_order_of_link_types(self):
        record = {"type": "task", "fields": {"a": {"type": "asset", "id": 1}, "b": {"type": "shot", "id": 2}}}
        self.assertEqual(link_type(record, ("shot", "asset")), "shot")
        self.assertEqual(link_type(record, ("asset", "shot")), "asset")
        self.assertIsNone(link_type(record, ("sequence",)))
        self.assertIsNone(link_type({"fields": {"a": {"type": "shot", "id": "x"}}}, ("shot",)))

    def test_initial_selection_reads_env_once_then_keeps_the_choice(self):
        os.environ["CORELINE_TASK_TYPE"] = "task"
        os.environ["CORELINE_TASK_ID"] = "1"
        def respond(method, path, body):
            if path == "/context":
                return 500, {"error": "context was read after the environment selection"}
            return 200, {"path": "/p/v%03d.hip" % body["id"], "version": body["id"], "template": body["template"]}
        agent = self._agent(respond)
        client = agent.client()
        first = save_version(client, self.host, self.selection, exists=_never_exists)
        self.assertEqual(first["path"], "/p/v001.hip")
        os.environ["CORELINE_TASK_ID"] = "2"
        second = save_version(client, self.host, self.selection, exists=_never_exists)
        self.assertEqual(second["path"], "/p/v001.hip")
        self.assertEqual([call[3]["id"] for call in agent.seen if call[1] == "/workfile"], [1, 1])
        self.assertNotIn("/context", self._paths(agent))

    def test_initial_selection_uses_context_once_when_env_is_absent(self):
        def respond(method, path, body):
            if path == "/context":
                self.assertEqual(method, "GET")
                return 200, {"type": "task", "id": 4}
            return 200, {"path": "/p/from-context.hip", "version": 1, "template": body["template"]}
        agent = self._agent(respond)
        client = agent.client()
        save_version(client, self.host, self.selection, exists=_never_exists)
        save_version(client, self.host, self.selection, exists=_never_exists)
        context_calls = [call for call in agent.seen if call[1] == "/context"]
        self.assertEqual(len(context_calls), 1)
        self.assertEqual(agent.seen[-1][3]["id"], 4)
