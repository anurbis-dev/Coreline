"""Client for the Cuetrack desktop agent's localhost API (ADR-0011, ADR-0014).

Pure standard library and no bpy, so it runs and is tested outside Blender.
"""

import json
import os
import urllib.error
import urllib.request

TOKEN_HEADER = "X-Cuetrack-Agent-Token"


class AgentError(Exception):
    pass


class AgentClient:
    def __init__(self, url=None, token=None, timeout=5.0):
        # When Blender was started by the agent, these come from the environment.
        self.url = (url or os.environ.get("CUETRACK_AGENT_URL", "http://127.0.0.1:7801")).rstrip("/")
        self.token = token or os.environ.get("CUETRACK_AGENT_TOKEN", "")
        self.timeout = timeout

    def _open(self, path, timeout=None, method="GET", body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.url + path, data=data, method=method, headers={TOKEN_HEADER: self.token, "Content-Type": "application/json"})
        try:
            return urllib.request.urlopen(req, timeout=timeout or self.timeout)
        except urllib.error.HTTPError as e:
            try:
                message = json.loads(e.read().decode("utf-8")).get("error", str(e))
                # Server errors passed through the agent are {"code", "message"} objects.
                if isinstance(message, dict):
                    message = message.get("message", str(message))
            except ValueError:
                message = str(e)
            raise AgentError("%s %s: %s" % (method, path, message)) from None
        except urllib.error.URLError as e:
            raise AgentError("the Cuetrack agent is not reachable at %s (%s)" % (self.url, e.reason)) from None

    def _json(self, path, method="GET", body=None):
        with self._open(path, method=method, body=body) as res:
            return json.loads(res.read().decode("utf-8"))

    def status(self):
        return self._json("/status")

    def record(self, entity_type, record_id):
        return self._json("/records/%s/%d" % (entity_type, int(record_id)))

    def view(self, name):
        return self._json("/views/%s" % name)

    def launch(self, app, entity_type=None, record_id=None):
        body = {"app": app}
        if entity_type:
            body["task"] = {"type": entity_type, "id": int(record_id)}
        return self._json("/launch", method="POST", body=body)

    # Folders, work files, and publishing (ADR-0016). Paths come from the studio's pipeline configuration.

    def folders(self, entity_type, record_id):
        """Creates the folders for a record; returns their paths."""
        return self._json("/folders", method="POST", body={"type": entity_type, "id": int(record_id)})["folders"]

    def workfile(self, entity_type, record_id, template, values=None):
        """Path of the next work file version: {"path", "version", "template"}. Its folder is created."""
        return self._json("/workfile", method="POST", body={"type": entity_type, "id": int(record_id), "template": template, "values": values or {}})

    def publish(self, entity_type, record_id, template, file, values=None, description=None):
        """Copies a file (or "name.####.exr" sequence) into the next publish version and records it."""
        body = {"type": entity_type, "id": int(record_id), "template": template, "file": file, "values": values or {}}
        if description:
            body["description"] = description
        return self._json("/publish", method="POST", body=body)

    def events(self, timeout=60.0):
        """Yields (event, data) from the agent's event stream. Blocks; run it in a thread."""
        with self._open("/events", timeout=timeout) as res:
            event, data = "message", []
            for raw in res:
                line = raw.decode("utf-8").rstrip("\r\n")
                if line == "":
                    if data:
                        yield event, json.loads("\n".join(data))
                    event, data = "message", []
                elif line.startswith(":"):
                    continue
                elif line.startswith("event:"):
                    event = line[6:].strip()
                elif line.startswith("data:"):
                    data.append(line[5:].strip())


def current_task():
    """(type, id) of the task Blender was started for, or None."""
    t, i = os.environ.get("CUETRACK_TASK_TYPE"), os.environ.get("CUETRACK_TASK_ID")
    return (t, int(i)) if t and i else None


def changed_record(change, entity_type, record_id):
    """The new version of the given record inside a change event, or None."""
    for r in change.get("records", []):
        if r.get("type") == entity_type and r.get("id") == record_id:
            return r
    return None
