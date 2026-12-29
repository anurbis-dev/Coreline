"""The six panel actions, shared by every DCC. No DCC imports.

`context_task` lives in `client.py`. `Selection` holds the task the panel is
using. The first action that needs a task fills it from `context_task` once
(environment, then GET /context). After that, and after `use_task`, these
functions do not read the process environment.

Each function returns {"ok", "code", "params", "message", "path"}. `code` and
`params` are the strings.json id and its values; `message` is that text in
English, or the agent's own error text. `list_tasks` also returns `tasks`
({type, id, version, name, status, due}). `status_choices` also returns
`field` (the status field's key) and `statuses` ({key, label, color}).
`active_task` returns what a panel shows about the task its actions use.
`choose_language` sets the language of every message (ADR-0121).
"""

import os

from . import host as _host
from .client import AgentError, context_task
from . import strings as _strings
from .strings import text


def _result(ok, code, path=None, params=None, **extra):
    params = params or {}
    out = {"ok": bool(ok), "code": code, "params": params, "message": text(code, **params) if code else "", "path": path}
    out.update(extra)
    return out


def _failed(error, **extra):
    """Result for an AgentError. The agent's text is kept as the message."""
    out = _result(False, error.code or "", params=dict(error.params), **extra)
    out["message"] = str(error)
    return out


def _values(host, ext=None):
    """Template values the agent already accepts on /workfile and /publish."""
    return {"app": host.app_key, "ext": ext or host.ext}


def _ext_of(path):
    """Lowercase extension of `path` without the dot, or None."""
    ext = os.path.splitext(os.path.basename(path or ""))[1]
    return ext[1:].lower() if len(ext) > 1 else None


class Selection:
    """The task this panel is using.

    Empty until `use_task`, or until `resolve` calls `context_task` once.
    `on_change(task)` is called after the task is set, for example
    `presence.Presence.set_task`; an error it raises is ignored.
    """

    def __init__(self, on_change=None):
        self.task = None
        self._picked = False
        self._on_change = on_change

    def _changed(self):
        if self._on_change is None:
            return
        try:
            self._on_change(self.task)
        except Exception:
            pass

    def choose(self, entity_type, record_id):
        self.task = (entity_type, int(record_id))
        self._picked = True
        self._changed()

    def resolve(self, client):
        if self._picked:
            return self.task
        task = context_task(client)
        self.task = task
        self._picked = True
        self._changed()
        return task


def choose_language(client, host_locale=None):
    """Set the panel language: the Coreline account's (GET /language), else `host_locale`, else English.

    An agent that is not reachable, or too old to answer /language, counts as an
    account without a language. Returns the language now in use.
    """
    account = None
    try:
        data = client.language()
        if isinstance(data, dict):
            account = data.get("language")
    except Exception:
        # Any failure (unreachable, too old, a malformed answer) leaves the host's language.
        pass
    return _strings.set_language(_strings.resolve(account, host_locale))


def _task(client, selection):
    task = selection.resolve(client)
    if not task or not task[0] or task[1] is None:
        return None
    return (task[0], int(task[1]))


def _record(client, task):
    """The task record from the agent's cache, or {} when it cannot be read."""
    try:
        rec = client.record(task[0], task[1])
    except AgentError:
        return {}
    return rec if isinstance(rec, dict) else {}


def _setting(host, name, default):
    value = getattr(host, name, None)
    return default if value is None or value == "" else value


def link_type(record, link_types):
    """The first of `link_types` that is the record's own type or the type of one of its entity links."""
    if not isinstance(record, dict):
        return None
    wanted = [t for t in link_types if isinstance(t, str) and t]
    found = set()
    if record.get("type") in wanted:
        found.add(record.get("type"))
    fields = record.get("fields") if isinstance(record.get("fields"), dict) else {}
    for value in fields.values():
        if isinstance(value, dict) and isinstance(value.get("type"), str) and isinstance(value.get("id"), int):
            found.add(value["type"])
    for candidate in wanted:
        if candidate in found:
            return candidate
    return None


def templates_for(host, record):
    """(work template, publish template) for this task on this host. See host.py."""
    link_types = _setting(host, "link_types", _host.LINK_TYPES)
    if isinstance(link_types, str):
        link_types = [part.strip() for part in link_types.split(",")]
    link = link_type(record, link_types) or _setting(host, "default_link", list(link_types)[0] if link_types else "shot")
    work = _setting(host, "work_template", _host.WORK_TEMPLATE).replace("{link}", link)
    publish_template = _setting(host, "publish_template", _host.PUBLISH_TEMPLATE).replace("{link}", link)
    return work, publish_template


def _task_label(task, record):
    name = (record.get("fields") or {}).get("name") if isinstance(record.get("fields"), dict) else None
    ident = "%s %d" % (task[0], task[1])
    return "%s (%s)" % (name, ident) if isinstance(name, str) and name else ident


def list_tasks(client):
    """GET /views/my_tasks, shaped for the panel list."""
    try:
        data = client.view("my_tasks")
    except AgentError as e:
        return _failed(e, tasks=[])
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
    return _result(True, "tasks.listed", params={"count": len(tasks)}, tasks=tasks)


def use_task(client, selection, entity_type, record_id):
    """Remember (type, id) for this machine via PUT /context. Does not write the file itself."""
    try:
        client.set_context(entity_type, record_id)
    except AgentError as e:
        return _failed(e)
    selection.choose(entity_type, record_id)
    return _result(True, "task.using", params={"task": "%s %d" % (entity_type, int(record_id))})


def active_task(client, selection):
    """The task Open, Save version, Publish, and Hand in act on, for the panel to show.

    Returns `task` ((type, id) or None), `label`, and the status dropdown for that
    task's type: `field`, `statuses`, and `status_message` when they could not be
    loaded. `ok` is False when there is no task; panels then disable the actions.
    """
    empty = {"task": None, "label": "", "field": None, "statuses": [], "status_message": ""}
    try:
        task = _task(client, selection)
    except AgentError as e:
        return _failed(e, **empty)
    if not task:
        return _result(False, "task.none", **empty)
    label = _task_label(task, _record(client, task))
    choices = status_choices(client, task[0])
    return _result(
        True,
        "label.active_task",
        params={"task": label},
        task=task,
        label=label,
        field=choices.get("field"),
        statuses=choices.get("statuses") or [],
        status_message="" if choices.get("ok") else choices.get("message") or "",
    )


def open_task(client, host, selection):
    """Open the newest work file already on disk. Does not create a version or discard changes."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "task.none")
        if host.has_unsaved_changes():
            return _result(False, "open.unsaved")
        work, _publish = templates_for(host, _record(client, task))
        found = client.workfile(task[0], task[1], work, _values(host), latest=True)
    except AgentError as e:
        return _failed(e)
    if found.get("exists") is not True or not found.get("path"):
        return _result(False, "open.none")
    path = found["path"]
    host.open_file(path)
    return _result(True, "open.done", path, params={"path": path})


def save_version(client, host, selection, exists=os.path.exists):
    """POST /workfile for the next version, then host.save_as(path). Never overwrites a file."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "task.none")
        work, _publish = templates_for(host, _record(client, task))
        target = client.workfile(task[0], task[1], work, _values(host))
    except AgentError as e:
        return _failed(e)
    path = target.get("path")
    if not path:
        return _result(False, "save.no_path")
    # Another seat may have saved this version since the agent looked. The next
    # press asks again, and the agent then returns the version after it.
    if exists(path):
        return _result(False, "save.exists", path, params={"path": path})
    host.save_as(path)
    version = target.get("version")
    if version is None:
        return _result(True, "save.done_path", path, params={"path": path})
    return _result(True, "save.done", path, params={"version": version, "path": path})


def publish(client, host, selection, description=None):
    """Save the current file, then POST /publish with that path and its own extension."""
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "task.none")
        _work, template = templates_for(host, _record(client, task))
        host.save()
        path = host.current_path()
        if not path:
            return _result(False, "publish.no_path")
        result = client.publish(task[0], task[1], template, path, _values(host, _ext_of(path)), description)
    except AgentError as e:
        return _failed(e)
    plan = result.get("plan") if isinstance(result, dict) else None
    version = plan.get("version") if isinstance(plan, dict) else None
    published = plan.get("path") if isinstance(plan, dict) else None
    if version is None:
        return _result(True, "publish.done_plain", published or path)
    return _result(True, "publish.done", published or path, params={"version": version})


def hand_in(client, selection, field, status):
    """POST /update sets the status field `field` (from status_choices) to the key the artist picked."""
    if not status:
        return _result(False, "hand_in.pick")
    if not field:
        return _result(False, "hand_in.no_field")
    try:
        task = _task(client, selection)
        if not task:
            return _result(False, "task.none")
        rec = client.record(task[0], task[1])
        version = rec.get("version")
        if not isinstance(version, int) or isinstance(version, bool):
            return _result(False, "hand_in.no_version")
        client.update(task[0], task[1], version, {field: status})
    except AgentError as e:
        return _failed(e)
    return _result(True, "hand_in.done")


def _status_field(fields):
    status_fields = [field for field in fields if isinstance(field, dict) and field.get("type") == "status"]
    for field in status_fields:
        if field.get("key") == "status":
            return field
    return status_fields[0] if status_fields else None


def status_choices(client, entity_type):
    """Non-hidden statuses of the type's status field, as GET /meta already filtered them.

    When several fields have type status, the field whose key is "status" wins,
    otherwise the first status field. `field` is that field's key, which
    hand_in writes. The list is not filtered again.
    """
    try:
        # Status labels in the language the panel shows, resolved by the server (ADR-0119, ADR-0121).
        meta = client.meta(entity_type, _strings.language())
    except AgentError as e:
        return _failed(e, field=None, statuses=[])
    fields = meta.get("fields") if isinstance(meta.get("fields"), list) else []
    field = _status_field(fields)
    if field is None:
        return _result(False, "hand_in.no_field", field=None, statuses=[])
    statuses = field.get("statuses") if isinstance(field.get("statuses"), list) else []
    return _result(True, "", field=field.get("key"), statuses=list(statuses))
