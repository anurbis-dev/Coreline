"""Unit tests for the parts of the client that need no agent: python3 -m unittest discover -s integrations/blender/tests"""

import os
import sys
import unittest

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


if __name__ == "__main__":
    unittest.main()
