"""Connected programs (ADR-0047). Run: python -m unittest discover -s integrations/common/tests"""

import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.append(os.path.dirname(__file__))

from coreline_common import actions, presence  # noqa: E402
from coreline_common.client import AgentClient  # noqa: E402
from support import FakeAgent  # noqa: E402
from test_client import IsolatedEnv  # noqa: E402


def _wait(condition, seconds=3.0):
    end = time.time() + seconds
    while time.time() < end:
        if condition():
            return True
        time.sleep(0.02)
    return condition()


class PresenceTest(IsolatedEnv):
    def setUp(self):
        IsolatedEnv.setUp(self)
        self.lock = threading.Lock()
        self.answer = (200, {"heartbeatMs": 50})

    def agent(self):
        def respond(method, path, body):
            with self.lock:
                return self.answer
        agent = FakeAgent(respond)
        self.addCleanup(agent.close)
        return agent

    def calls(self, agent, method=None):
        return [(m, p, b) for m, p, _token, b in list(agent.seen) if method is None or m == method]

    def test_registers_heartbeats_at_the_agent_interval_follows_the_task_and_says_goodbye(self):
        os.environ["CORELINE_PROJECT_ID"] = "3"
        self.addCleanup(os.environ.pop, "CORELINE_PROJECT_ID", None)
        agent = self.agent()
        me = presence.Presence("blender", "4.2.1 LTS", make_client=lambda: AgentClient(url=agent.url, token="tok", timeout=1), pid=99)
        me.min_interval = 0.01
        me.start()
        self.assertTrue(_wait(lambda: len(self.calls(agent, "POST")) >= 3), "heartbeats follow heartbeatMs")
        method, path, body = self.calls(agent, "POST")[0]
        self.assertEqual(path, "/programs")
        self.assertEqual(body, {"id": me.id, "program": "blender", "pid": 99, "version": "4.2.1 LTS", "project": 3})
        self.assertTrue(me.registered)

        # A task picked in the panel is sent at once. The agent replaces the project when it has the task cached.
        selection = actions.Selection(on_change=me.set_task)
        selection.choose("task", 7)
        self.assertTrue(_wait(lambda: self.calls(agent, "POST")[-1][2].get("task") == {"type": "task", "id": 7}))
        self.assertEqual(self.calls(agent, "POST")[-1][2]["project"], 3)

        me.stop()
        last = agent.seen[-1]
        self.assertEqual((last[0], last[1]), ("DELETE", "/programs/" + me.id))
        count = len(agent.seen)
        time.sleep(0.15)
        self.assertEqual(len(agent.seen), count, "nothing is sent after the goodbye")
        me.stop()

    def test_an_old_agent_is_asked_rarely_and_nothing_raises(self):
        self.answer = (404, {"error": "not found"})
        agent = self.agent()
        me = presence.Presence("maya", "2025", make_client=lambda: AgentClient(url=agent.url, token="tok", timeout=1))
        me.start()
        self.assertTrue(_wait(lambda: me.registered is False))
        time.sleep(0.2)
        self.assertEqual(len(self.calls(agent, "POST")), 1, "a 404 waits OLD_AGENT_INTERVAL")
        me.stop()
        self.assertEqual(self.calls(agent, "DELETE"), [], "no goodbye to an agent that never registered us")

    def test_an_unreachable_agent_does_not_raise(self):
        me = presence.Presence("houdini", None, make_client=lambda: AgentClient(url="http://127.0.0.1:9", token="tok", timeout=0.2))
        me.start()
        self.assertTrue(_wait(lambda: me.registered is False))
        me.stop()
        me.set_task(("task", 1))

    def test_one_presence_per_process(self):
        agent = self.agent()
        os.environ["CORELINE_AGENT_URL"], os.environ["CORELINE_AGENT_TOKEN"] = agent.url, "tok"
        presence.task_changed(("task", 1))  # Nothing connected yet: ignored.

        def broken_version():
            raise RuntimeError("no host API")

        first = presence.connect("houdini", broken_version)
        self.assertIs(presence.connect("houdini", "20.5"), first)
        self.assertIsNone(first.version)
        presence.task_changed(("task", 4))
        self.assertTrue(_wait(lambda: any(b and b.get("task") == {"type": "task", "id": 4} for _m, _p, b in self.calls(agent, "POST"))))
        presence.disconnect()
        self.assertEqual(self.calls(agent)[-1][:2], ("DELETE", "/programs/" + first.id))
        presence.disconnect()
        second = presence.connect("houdini", lambda: "20.5.410")
        self.addCleanup(presence.disconnect)
        self.assertIsNot(second, first)
        self.assertEqual(second.version, "20.5.410")

    def test_the_body_is_clean(self):
        os.environ["CORELINE_TASK_TYPE"], os.environ["CORELINE_TASK_ID"] = "task", "5"
        me = presence.Presence("substance_painter", "10.1\n\x00" + "x" * 100, make_client=lambda: None, pid=1)
        body = me.body()
        self.assertEqual(body["task"], {"type": "task", "id": 5})
        self.assertEqual(len(body["version"]), 64)
        self.assertNotIn("\n", body["version"])
        me.set_task(None)
        self.assertNotIn("task", me.body())
        for bad in (("task", 0), ("task", -1), ("x" * 65, 1), ("task\n", 1), ("task", "abc"), ("task", True), "t", None):
            me.set_task(bad)
            self.assertNotIn("task", me.body(), bad)
        # A malformed variable from the launch is ignored, not raised into the host.
        os.environ["CORELINE_TASK_ID"] = "abc"
        self.assertNotIn("task", presence.Presence("maya", make_client=lambda: None).body())
        self.assertNotIn("version", presence.Presence("maya", "  ", make_client=lambda: None).body())
        # A Selection without a listener and one whose listener fails both keep working.
        actions.Selection().choose("task", 1)
        broken = actions.Selection(on_change=lambda task: 1 / 0)
        broken.choose("task", 2)
        self.assertEqual(broken.task, ("task", 2))


if __name__ == "__main__":
    unittest.main()
