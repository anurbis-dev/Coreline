"""Client for the Coreline desktop agent's localhost API (ADR-0011, ADR-0014, ADR-0032).

Pure standard library and no DCC imports. This module owns `discover` and
`context_task` (the initial task selection). Panel actions live in `actions.py`
and call `context_task` only when the artist has not chosen a task yet.
"""

import json
import os
import socket
import urllib.error
import urllib.parse
import urllib.request

from .strings import text

TOKEN_HEADER = "X-Coreline-Agent-Token"
# Sent too, with the same token, while agents from before the rename (ADR-0035) may still run: they read only this one.
LEGACY_TOKEN_HEADER = "X-Cuetrack-Agent-Token"
_DEFAULT_URL = "http://127.0.0.1:7801"

# Short calls read the agent's cache. File calls (folders, work files, publish)
# copy or create files, possibly on network storage, and get a long timeout.
DEFAULT_TIMEOUT = 5.0
FILE_TIMEOUT = 900.0

# The agent is on this machine. A system proxy (http_proxy) must never see the
# local token, so requests skip every proxy.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class AgentError(Exception):
    """A failed agent call. `code` and `params` are the strings.json id, when this client wrote the message.

    `status` is the agent's HTTP status when it answered with an error, else None.
    """

    def __init__(self, message, code=None, params=None, status=None):
        Exception.__init__(self, message)
        self.code = code
        self.params = params or {}
        self.status = status


class AgentTimeout(AgentError):
    """The agent did not answer in time. For a file call it may still be working."""


def env_var(name):
    """`CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new one is unset (ADR-0035).

    Programs started by an agent from before the rename have only the old names.
    """
    new = "CORELINE_" + name
    return os.environ[new] if new in os.environ else os.environ.get("CUETRACK_" + name)


def _default_config_path():
    """~/.coreline/agent.json, or ~/.cuetrack/agent.json written by an agent from before the rename (ADR-0035)."""
    home = os.path.expanduser("~")
    path = os.path.join(home, ".coreline", "agent.json")
    legacy = os.path.join(home, ".cuetrack", "agent.json")
    return legacy if not os.path.exists(path) and os.path.exists(legacy) else path


def _read_agent_file(config_path):
    """(url, token) from agent.json, or (None, None) for each value that is missing."""
    path = config_path or _default_config_path()
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    port = data.get("port", 7801)
    url = "http://127.0.0.1:%s" % port if isinstance(port, int) and not isinstance(port, bool) else None
    token = data.get("localToken")
    return url, token if isinstance(token, str) else None


def discover(config_path=None):
    """URL and token for the localhost agent.

    `CORELINE_AGENT_URL` and `CORELINE_AGENT_TOKEN` (or their old CUETRACK_
    names) win when set. When one of them is absent, the missing value comes
    from `~/.coreline/agent.json` (`port`, `localToken`), the same local token
    the agent already writes.
    Returns {"url", "token"}. Does not open a connection.
    """
    env_url = env_var("AGENT_URL") or None
    url = env_url.rstrip("/") if env_url else None
    token = env_var("AGENT_TOKEN")
    if url is None or token is None:
        file_url, file_token = _read_agent_file(config_path)
        if url is None:
            url = file_url
        if token is None:
            token = file_token
    return {"url": (url or _DEFAULT_URL).rstrip("/"), "token": token or ""}


def _is_timeout(error):
    return isinstance(error, (socket.timeout, TimeoutError))


class AgentClient:
    def __init__(self, url=None, token=None, timeout=DEFAULT_TIMEOUT, config_path=None, file_timeout=FILE_TIMEOUT):
        # Explicit arguments win. Otherwise discover() (environment, then agent.json).
        if url is None or token is None:
            found = discover(config_path)
            if url is None:
                url = found["url"]
            if token is None:
                token = found["token"]
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.file_timeout = file_timeout

    def _timeout_error(self, path, timeout, timeout_code):
        code = timeout_code or "error.timeout"
        params = {"path": path, "seconds": int(timeout)}
        return AgentTimeout(text(code, **params), code, params)

    def _open(self, path, timeout=None, method="GET", body=None, timeout_code=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.url + path, data=data, method=method, headers={TOKEN_HEADER: self.token, LEGACY_TOKEN_HEADER: self.token, "Content-Type": "application/json"})
        timeout = timeout or self.timeout
        try:
            return _OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            try:
                message = json.loads(e.read().decode("utf-8")).get("error", str(e))
                # Server errors passed through the agent are {"code", "message"} objects.
                if isinstance(message, dict):
                    message = message.get("message", str(message))
            except ValueError:
                message = str(e)
            params = {"method": method, "path": path, "message": message}
            raise AgentError(text("error.http", **params), "error.http", params, status=e.code) from None
        except urllib.error.URLError as e:
            if _is_timeout(e.reason):
                raise self._timeout_error(path, timeout, timeout_code) from None
            params = {"url": self.url, "reason": e.reason}
            raise AgentError(text("error.unreachable", **params), "error.unreachable", params) from None
        except OSError as e:
            if _is_timeout(e):
                raise self._timeout_error(path, timeout, timeout_code) from None
            params = {"url": self.url, "reason": e}
            raise AgentError(text("error.unreachable", **params), "error.unreachable", params) from None

    def _json(self, path, method="GET", body=None, timeout=None, timeout_code=None):
        timeout = timeout or self.timeout
        with self._open(path, timeout=timeout, method=method, body=body, timeout_code=timeout_code) as res:
            try:
                raw = res.read()
            except OSError as e:
                if _is_timeout(e):
                    raise self._timeout_error(path, timeout, timeout_code) from None
                raise
            return json.loads(raw.decode("utf-8"))

    def status(self):
        return self._json("/status")

    def record(self, entity_type, record_id):
        return self._json("/records/%s/%d" % (urllib.parse.quote(str(entity_type), safe=""), int(record_id)))

    def view(self, name):
        return self._json("/views/%s" % urllib.parse.quote(str(name), safe=""))

    def launch(self, app, entity_type=None, record_id=None):
        body = {"app": app}
        if entity_type:
            body["task"] = {"type": entity_type, "id": int(record_id)}
        return self._json("/launch", method="POST", body=body)

    # Folders, work files, and publishing (ADR-0016). Paths come from the studio's pipeline configuration.
    # These touch storage and use `file_timeout`.

    def folders(self, entity_type, record_id):
        """Creates the folders for a record; returns their paths."""
        body = {"type": entity_type, "id": int(record_id)}
        return self._json("/folders", method="POST", body=body, timeout=self.file_timeout)["folders"]

    def workfile(self, entity_type, record_id, template, values=None, latest=False):
        """Next work file, or with latest=True the highest version already on disk.

        Without latest: {"path", "version", "template"}. The agent creates the folder.
        With latest: {"path", "version", "exists": true}, or {"exists": false} when
        the next version would be 1. That call does not create a version.
        """
        body = {"type": entity_type, "id": int(record_id), "template": template, "values": values or {}}
        if latest:
            body["latest"] = True
        return self._json("/workfile", method="POST", body=body, timeout=self.file_timeout)

    def publish(self, entity_type, record_id, template, file, values=None, description=None):
        """Copies a file (or "name.####.exr" sequence) into the next publish version and records it.

        A timeout raises AgentTimeout with the "error.timeout_publish" message: the
        agent may still finish the copy, so the artist must check before retrying.
        """
        body = {"type": entity_type, "id": int(record_id), "template": template, "file": file, "values": values or {}}
        if description:
            body["description"] = description
        return self._json("/publish", method="POST", body=body, timeout=self.file_timeout, timeout_code="error.timeout_publish")

    def update(self, entity_type, record_id, version, fields):
        """POST /update. `fields` is the partial record; the caller supplies every value."""
        body = {"type": entity_type, "id": int(record_id), "version": int(version), "fields": fields}
        return self._json("/update", method="POST", body=body)

    def meta(self, entity_type, language=None):
        """Panel fields for one entity type (GET /meta/:type), with names in `language` when given (ADR-0121)."""
        path = "/meta/%s" % urllib.parse.quote(str(entity_type), safe="")
        if language:
            path += "?language=%s" % urllib.parse.quote(str(language), safe="")
        return self._json(path)

    def language(self):
        """The Coreline account's interface language: {"language": "en" | "ru" | None} (GET /language, ADR-0121)."""
        return self._json("/language")

    def context(self):
        """Active task from the agent, or {"type": null, "id": null}. Does not read the environment."""
        return self._json("/context")

    def set_context(self, entity_type, record_id):
        """Remember the active task. The agent writes its context file; this client does not."""
        return self._json("/context", method="PUT", body={"type": entity_type, "id": int(record_id)})

    # Connected programs (ADR-0047). `presence.Presence` calls these; hosts do not.

    def register_program(self, body):
        """POST /programs: register this program or repeat it as the heartbeat. Returns {program, heartbeatMs, expiresMs}."""
        return self._json("/programs", method="POST", body=body)

    def unregister_program(self, program_id):
        """DELETE /programs/:id when the program closes."""
        return self._json("/programs/%s" % urllib.parse.quote(str(program_id), safe=""), method="DELETE")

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


def context_task(client):
    """Initial task for this process: (type, id), or None.

    Both `CORELINE_TASK_TYPE` and `CORELINE_TASK_ID` win when they are set.
    Only if either is absent does this call GET /context. It never writes the
    context file. `actions.Selection` calls this once, before the artist picks
    a task; later actions use that choice and do not read the environment again.
    """
    entity_type = env_var("TASK_TYPE")
    record_id = env_var("TASK_ID")
    if entity_type and record_id:
        return (entity_type, int(record_id))
    data = client.context()
    if isinstance(data, dict) and data.get("type") and data.get("id") is not None:
        return (data["type"], int(data["id"]))
    return None


def current_task():
    """(type, id) of the task this process was started for, or None.

    Environment only. Prefer `context_task` when a saved choice should count.
    """
    t, i = env_var("TASK_TYPE"), env_var("TASK_ID")
    return (t, int(i)) if t and i else None


def changed_record(change, entity_type, record_id):
    """The new version of the given record inside a change event, or None."""
    for r in change.get("records", []):
        if r.get("type") == entity_type and r.get("id") == record_id:
            return r
    return None
