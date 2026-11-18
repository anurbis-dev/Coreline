"""Run by the agent test (apps/agent/src/agent.test.ts) as a stand-in for Blender, started through /launch.

Reads the task it was started for, then waits for one live change of it, writing both to $CHECK_OUT.
"""

import json
import os
import sys
import time

# The add-on's own copy of the shared client: the add-on package __init__ needs Blender's bpy.
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "cuetrack"))
from cuetrack_common.client import AgentClient, changed_record, current_task  # noqa: E402

out = os.environ["CHECK_OUT"]
task = current_task()
client = AgentClient()


def write(kind, payload):
    with open(out, "a", encoding="utf-8") as f:
        f.write(json.dumps({"kind": kind, "payload": payload}) + "\n")


write("context", {"task": task, "project": os.environ.get("CUETRACK_PROJECT_ID")})
write("record", client.record(*task))
deadline = time.time() + 20
for event, data in client.events(timeout=20):
    if event == "hello":
        write("listening", data)
    if event == "change":
        rec = changed_record(data, *task)
        if rec:
            write("change", rec)
            break
    if time.time() > deadline:
        break
