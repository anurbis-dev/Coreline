"""Shared agent client. Run: python -m unittest discover -s integrations/common/tests"""

import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.append(os.path.dirname(__file__))

from coreline_common.client import AgentClient, AgentError, AgentTimeout, changed_record, context_task, current_task, discover  # noqa: E402
from support import FakeAgent  # noqa: E402

_ENV = (
    "CORELINE_AGENT_URL",
    "CORELINE_AGENT_TOKEN",
    "CORELINE_TASK_TYPE",
    "CORELINE_TASK_ID",
    "CUETRACK_AGENT_URL",
    "CUETRACK_AGENT_TOKEN",
    "CUETRACK_TASK_TYPE",
    "CUETRACK_TASK_ID",
    "HOME",
    "USERPROFILE",
    "http_proxy",
    "HTTP_PROXY",
    "no_proxy",
    "NO_PROXY",
)


class IsolatedEnv(unittest.TestCase):
    def setUp(self):
        self._saved = {key: os.environ.get(key) for key in _ENV}
        for key in _ENV:
            os.environ.pop(key, None)

    def tearDown(self):
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


class ClientTest(IsolatedEnv):
    def test_current_task_from_environment(self):
        os.environ["CORELINE_TASK_TYPE"], os.environ["CORELINE_TASK_ID"] = "task", "42"
        self.assertEqual(current_task(), ("task", 42))
        del os.environ["CORELINE_TASK_TYPE"]
        self.assertIsNone(current_task())

    def test_old_variable_names_work_until_the_new_ones_are_set(self):
        # Programs started by an agent from before the rename (ADR-0035) have only CUETRACK_ names.
        os.environ["CUETRACK_TASK_TYPE"], os.environ["CUETRACK_TASK_ID"] = "task", "7"
        os.environ["CUETRACK_AGENT_URL"], os.environ["CUETRACK_AGENT_TOKEN"] = "http://127.0.0.1:9/", "old-token"
        self.assertEqual(current_task(), ("task", 7))
        self.assertEqual(discover(os.path.join(tempfile.gettempdir(), "coreline-missing-agent.json")), {"url": "http://127.0.0.1:9", "token": "old-token"})
        os.environ["CORELINE_TASK_ID"], os.environ["CORELINE_AGENT_TOKEN"] = "8", "new-token"
        self.assertEqual(current_task(), ("task", 8))
        self.assertEqual(discover(os.path.join(tempfile.gettempdir(), "coreline-missing-agent.json"))["token"], "new-token")

    def test_default_agent_file_is_in_coreline_then_in_the_old_folder(self):
        with tempfile.TemporaryDirectory() as home:
            os.environ["HOME"] = os.environ["USERPROFILE"] = home
            os.mkdir(os.path.join(home, ".cuetrack"))
            with open(os.path.join(home, ".cuetrack", "agent.json"), "w", encoding="utf-8") as fh:
                json.dump({"port": 7812, "localToken": "old-folder"}, fh)
            self.assertEqual(discover(), {"url": "http://127.0.0.1:7812", "token": "old-folder"})
            os.mkdir(os.path.join(home, ".coreline"))
            with open(os.path.join(home, ".coreline", "agent.json"), "w", encoding="utf-8") as fh:
                json.dump({"port": 7813, "localToken": "new-folder"}, fh)
            self.assertEqual(discover(), {"url": "http://127.0.0.1:7813", "token": "new-folder"})

    def test_changed_record_picks_the_task(self):
        change = {"records": [{"type": "task", "id": 1}, {"type": "task", "id": 2, "fields": {"status": "ip"}}]}
        self.assertEqual(changed_record(change, "task", 2)["fields"]["status"], "ip")
        self.assertIsNone(changed_record(change, "shot", 2))

    def test_unreachable_agent_is_a_clear_error(self):
        with self.assertRaises(AgentError) as ctx:
            AgentClient(url="http://127.0.0.1:9", token="x", timeout=1).status()
        self.assertIn("not reachable", str(ctx.exception))

    def test_discover_from_env_does_not_need_the_file(self):
        os.environ["CORELINE_AGENT_URL"] = "http://127.0.0.1:9/"
        os.environ["CORELINE_AGENT_TOKEN"] = "env-token"
        found = discover(os.path.join(tempfile.gettempdir(), "coreline-missing-agent.json"))
        self.assertEqual(found, {"url": "http://127.0.0.1:9", "token": "env-token"})
        client = AgentClient()
        self.assertEqual(client.url, "http://127.0.0.1:9")
        self.assertEqual(client.token, "env-token")

    def test_discover_from_agent_json_when_env_is_absent(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "agent.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"port": 7811, "localToken": "file-token"}, fh)
            self.assertEqual(discover(path), {"url": "http://127.0.0.1:7811", "token": "file-token"})
            client = AgentClient(config_path=path)
            self.assertEqual(client.url, "http://127.0.0.1:7811")
            self.assertEqual(client.token, "file-token")

    def test_discover_env_wins_per_value_over_the_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "agent.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"port": 7811, "localToken": "file-token"}, fh)
            os.environ["CORELINE_AGENT_URL"] = "http://127.0.0.1:9"
            self.assertEqual(discover(path), {"url": "http://127.0.0.1:9", "token": "file-token"})
            os.environ["CORELINE_AGENT_TOKEN"] = "env-token"
            del os.environ["CORELINE_AGENT_URL"]
            self.assertEqual(discover(path), {"url": "http://127.0.0.1:7811", "token": "env-token"})

    def test_discover_bad_file_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "agent.json")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("{")
            self.assertEqual(discover(path), {"url": "http://127.0.0.1:7801", "token": ""})

    def test_context_task_env_wins_over_the_file_and_does_not_write(self):
        os.environ["CORELINE_TASK_TYPE"] = "task"
        os.environ["CORELINE_TASK_ID"] = "42"
        # Port 9 refuses the connection. Env must win without a request, so nothing is written.
        client = AgentClient(url="http://127.0.0.1:9", token="x", timeout=1)
        self.assertEqual(context_task(client), ("task", 42))

    def test_context_task_reads_context_only_when_env_is_absent(self):
        def respond(method, path, body):
            return 200, {"type": "shot", "id": 5}
        agent = FakeAgent(respond)
        self.addCleanup(agent.close)
        self.assertEqual(context_task(agent.client()), ("shot", 5))
        self.assertEqual([(call[0], call[1]) for call in agent.seen], [("GET", "/context")])
        # Both header names carry the token, so an agent from before the rename (ADR-0035) accepts it too.
        self.assertEqual((agent.seen[0][2], agent.legacy_tokens[0]), ("tok", "tok"))

    def test_context_task_one_env_var_is_not_enough(self):
        os.environ["CORELINE_TASK_TYPE"] = "task"
        def respond(method, path, body):
            return 200, {"type": None, "id": None}
        agent = FakeAgent(respond)
        self.addCleanup(agent.close)
        self.assertIsNone(context_task(agent.client()))
        self.assertEqual(agent.seen[0][1], "/context")


class DiskActionsTest(IsolatedEnv):
    def setUp(self):
        super().setUp()
        def respond(method, path, body):
            if path == "/publish":
                return 409, {"error": {"code": "conflict", "message": "version 3 of this is already published"}}
            if path == "/workfile":
                return 200, {"path": "/p/sh010_v004.blend", "version": 4, "template": body["template"]}
            return 200, {"folders": ["/p/a", "/p/a/b"]}
        self.agent = FakeAgent(respond)
        self.client = self.agent.client()

    def tearDown(self):
        self.agent.close()
        super().tearDown()

    def test_folders_workfile_and_publish_requests(self):
        self.assertEqual(self.client.folders("task", 7), ["/p/a", "/p/a/b"])
        wf = self.client.workfile("task", 7, "shot_work", {"app": "blender", "ext": "blend"})
        self.assertEqual(wf["version"], 4)
        self.assertEqual(
            self.agent.seen[1],
            ("POST", "/workfile", "tok", {"type": "task", "id": 7, "template": "shot_work", "values": {"app": "blender", "ext": "blend"}}),
        )

    def test_server_errors_read_as_their_message(self):
        with self.assertRaises(AgentError) as ctx:
            self.client.publish("task", 7, "shot_publish", "/p/sh010_v004.blend", description="first")
        self.assertIn("already published", str(ctx.exception))
        self.assertEqual(self.agent.seen[0][3]["description"], "first")


class TransportTest(IsolatedEnv):
    def _agent(self, responder):
        agent = FakeAgent(responder)
        self.addCleanup(agent.close)
        return agent

    def test_requests_to_the_agent_skip_the_system_proxy(self):
        agent = self._agent(lambda method, path, body: (200, {"ok": True}))
        # Port 9 refuses connections: a request sent through this proxy would fail.
        os.environ["http_proxy"] = os.environ["HTTP_PROXY"] = "http://127.0.0.1:9"
        self.assertEqual(agent.client().status(), {"ok": True})
        self.assertEqual(agent.seen[0][:3], ("GET", "/status", "tok"))

    def test_file_calls_use_the_long_timeout(self):
        def respond(method, path, body):
            time.sleep(0.6)
            return 200, {"path": "/p/v001.hip", "version": 1}
        agent = self._agent(respond)
        client = AgentClient(url=agent.url, token="tok", timeout=0.2, file_timeout=5)
        self.assertEqual(client.workfile("task", 1, "shot_work")["version"], 1)
        with self.assertRaises(AgentTimeout) as ctx:
            client.status()
        self.assertEqual(ctx.exception.code, "error.timeout")
        self.assertIn("/status", str(ctx.exception))

    def test_a_slow_publish_says_it_may_still_finish(self):
        def respond(method, path, body):
            time.sleep(0.8)
            return 201, {"plan": {"version": 1}}
        agent = self._agent(respond)
        client = AgentClient(url=agent.url, token="tok", timeout=5, file_timeout=0.2)
        with self.assertRaises(AgentTimeout) as ctx:
            client.publish("task", 1, "shot_publish", "/p/a.hip")
        self.assertIsInstance(ctx.exception, AgentError)
        self.assertEqual(ctx.exception.code, "error.timeout_publish")
        self.assertIn("may still finish", str(ctx.exception))
