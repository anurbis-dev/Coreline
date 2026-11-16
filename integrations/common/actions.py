"""The six panel actions, shared by every DCC. No DCC imports.

`context_task` lives in `client.py`. `Selection` holds the task the panel is
using. The first action that needs a task fills it from `context_task` once
(environment, then GET /context). After that, and after `use_task`, these
functions do not read the process environment.

Each function returns {"ok", "message", "path"}. `list_tasks` also returns
`tasks` ({type, id, version, name, status, due}). `status_choices` also
returns `statuses` ({key, label, color}).
"""

import os
import sys

_DIR = os.path.normpath(os.path.dirname(os.path.abspath(__file__)))
_CLIENT_FILE = os.path.join(_DIR, "client.py")


def _load_client():
    """The shared client module, the same object the Blender add-on re-exports.

    The add-on loads this file as `cuetrack_common_client` or as top-level
    `client`. A second import would be a second AgentError class, and these
    actions would miss it.
    """
    target = os.path.abspath(_CLIENT_FILE)

    def is_target(mod):
        mod_file = getattr(mod, "__file__", None)
        return bool(mod) and bool(mod_file) and os.path.abspath(mod_file) == target and hasattr(mod, "AgentError")

    for name in ("client", "cuetrack_common_client"):
        mod = sys.modules.get(name)
        if is_target(mod):
            return mod
    for mod in list(sys.modules.values()):
        if is_target(mod):
            return mod
    if _DIR not in sys.path:
        sys.path.insert(0, _DIR)
    import client as loaded
    if is_target(loaded):
        return loaded
    owner = sys.modules.get(loaded.context_task.__module__)
    if is_target(owner):
        return owner
    return loaded


_client = _load_client()
AgentError = _client.AgentError
context_task = _client.context_task


def _result(ok, message, path=None, **extra):
    out = {"ok": bool(ok), "message": message, "path": path}
    out.update(extra)
    return out


def _values(host):
    """Template values the agent already accepts on /workfile and /publish."""
    return {"app": host.app_key, "ext": host.ext}


class Selection:
    """The task this panel is using.

    Empty until `use_task`, or until `resolve` calls `context_task` once.
    """

    def __init__(self):
        self.task = None
        self._picked = False

    def choose(self, entity_type, record_id):
        self.task = (entity_type, int(record_id))
        self._picked = True

    def resolve(self, client):
        if self._picked:
            return self.task
        task = context_task(client)
        self.task = task
        self._picked = True
        return task


def _task(client, selection):
    task = selection.resolve(client)
    if not task or not task[0] or task[1] is None:
        return None
    return (task[0], int(task[1]))


def list_tasks(client):
    """GET /views/my_tasks, shaped for the panel list."""
    try:
        data = client.view("my_tasks")
    except AgentError as e:
        return _result(False, str(e), tasks=[])
    tasks = []
    for rec in data.get("records") or []:
        fields = rec.get("fields") if isinstance(rec.get("fields"), dict) else {}
        tasks.append({
            "type": rec.get("type"),
            "id": rec.get("id"),
            "version": rec.get("version"),
            "name": fields.get("name"),
            "status": fields.get("status"),
            "due": fields.get("due"),
        })
    return _result(True, "%d tasks" % len(tasks), tasks=tasks)


def use_task(client, selection, entity_type, record_id):
    """Remember (type, id) for this machine via PUT /context. Does not write the file itself."""
    try:
        client.set_context(entity_type, record_id)
    except AgentError as e:
        return _result(False, str(e))
    selection.choose(entity_type, record_id)
    return _result(True, "Using %s %d" % (entity_type, int(record_id)))


def open_task(client, host, selection):
    """Open the newest work file already on disk. Does not create a version."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "No task selected")
        found = client.workfile(task[0], task[1], host.work_template, _values(host), latest=True)
    except AgentError as e:
        return _result(False, str(e))
    if found.get("exists") is not True or not found.get("path"):
        return _result(False, "No work file on disk for this task yet")
    path = found["path"]
    host.open_file(path)
    return _result(True, "Opened %s" % path, path)


def save_version(client, host, selection):
    """POST /workfile for the next version, then host.save_as(path)."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "No task selected")
        target = client.workfile(task[0], task[1], host.work_template, _values(host))
    except AgentError as e:
        return _result(False, str(e))
    path = target.get("path")
    if not path:
        return _result(False, "The agent did not return a work file path")
    host.save_as(path)
    version = target.get("version")
    message = "Saved version %s: %s" % (version, path) if version is not None else "Saved %s" % path
    return _result(True, message, path)


def publish(client, host, selection, description=None):
    """Save the current file, then POST /publish with that path."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "No task selected")
        host.save()
        path = host.current_path()
        if not path:
            return _result(False, "Save the scene first (Save version)")
        result = client.publish(task[0], task[1], host.publish_template, path, _values(host), description)
    except AgentError as e:
        return _result(False, str(e))
    plan = result.get("plan") if isinstance(result, dict) else None
    version = plan.get("version") if isinstance(plan, dict) else None
    published = plan.get("path") if isinstance(plan, dict) else None
    message = "Published version %s" % version if version is not None else "Published"
    return _result(True, message, published or path)


def hand_in(client, selection, status):
    """POST /update sets the task's status field to the key the caller picked."""
    if not status:
        return _result(False, "Pick a status")
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "No task selected")
        rec = client.record(task[0], task[1])
        version = rec.get("version")
        if not isinstance(version, int) or isinstance(version, bool):
            return _result(False, "The task record has no version")
        client.update(task[0], task[1], version, {"status": status})
    except AgentError as e:
        return _result(False, str(e))
    return _result(True, "Status updated")


def _status_field(fields):
    status_fields = [field for field in fields if field.get("type") == "status"]
    for field in status_fields:
        if field.get("key") == "status":
            return field
    return status_fields[0] if status_fields else None


def status_choices(client, entity_type):
    """Non-hidden statuses of the task type's status field, as GET /meta already filtered them.

    When several fields have type status, the field whose key is "status" wins,
    otherwise the first status field. The list is not filtered again.
    """
    try:
        meta = client.meta(entity_type)
    except AgentError as e:
        return _result(False, str(e), statuses=[])
    fields = meta.get("fields") if isinstance(meta.get("fields"), list) else []
    field = _status_field(fields)
    if field is None:
        return _result(False, "No status field on this type", statuses=[])
    statuses = field.get("statuses") if isinstance(field.get("statuses"), list) else []
    return _result(True, "", statuses=list(statuses))
