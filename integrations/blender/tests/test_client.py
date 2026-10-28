"""Unit tests for the parts of the client that need no agent: python3 -m unittest discover -s integrations/blender/tests"""

import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

# The client module directly: the package __init__ needs Blender's bpy.
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "cuetrack"))
from client import AgentClient, AgentError, changed_record, current_task  # noqa: E402


class ClientTest(unittest.TestCase):
    def test_current_task_from_environment(self):
        os.environ["CUETRACK_TASK_TYPE"], os.environ["CUETRACK_TASK_ID"] = "task", "42"
        self.assertEqual(current_task(), ("task", 42))
        del os.environ["CUETRACK_TASK_TYPE"]
        self.assertIsNone(current_task())

    def test_changed_record_picks_the_task(self):
        change = {"records": [{"type": "task", "id": 1}, {"type": "task", "id": 2, "fields": {"status": "ip"}}]}
        self.assertEqual(changed_record(change, "task", 2)["fields"]["status"], "ip")
        self.assertIsNone(changed_record(change, "shot", 2))

    def test_unreachable_agent_is_a_clear_error(self):
        with self.assertRaises(AgentError) as ctx:
            AgentClient(url="http://127.0.0.1:9", token="x", timeout=1).status()
        self.assertIn("not reachable", str(ctx.exception))


class FakeAgent(BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeAgent.seen.append((self.path, self.headers.get("X-Cuetrack-Agent-Token"), body))
        if self.path == "/publish":
            self._send(409, {"error": {"code": "conflict", "message": "version 3 of this is already published"}})
        elif self.path == "/workfile":
            self._send(200, {"path": "/p/sh010_v004.blend", "version": 4, "template": body["template"]})
        else:
            self._send(200, {"folders": ["/p/a", "/p/a/b"]})

    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class DiskActionsTest(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), FakeAgent)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.client = AgentClient(url="http://127.0.0.1:%d" % self.server.server_port, token="tok")
        FakeAgent.seen = []

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_folders_workfile_and_publish_requests(self):
        self.assertEqual(self.client.folders("task", 7), ["/p/a", "/p/a/b"])
        wf = self.client.workfile("task", 7, "shot_work", {"app": "blender", "ext": "blend"})
        self.assertEqual(wf["version"], 4)
        self.assertEqual(FakeAgent.seen[1], ("/workfile", "tok", {"type": "task", "id": 7, "template": "shot_work", "values": {"app": "blender", "ext": "blend"}}))

    def test_server_errors_read_as_their_message(self):
        with self.assertRaises(AgentError) as ctx:
            self.client.publish("task", 7, "shot_publish", "/p/sh010_v004.blend", description="first")
        self.assertIn("already published", str(ctx.exception))
        self.assertEqual(FakeAgent.seen[0][2]["description"], "first")


if __name__ == "__main__":
    unittest.main()
