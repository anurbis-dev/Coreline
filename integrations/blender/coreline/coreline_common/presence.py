"""Tells the local agent that this program is running, for Coreline Deck's list of connected programs (ADR-0047).

`Presence(program, version).start()` registers with POST /programs from a
background thread, repeats it at the interval the agent answers with, sends the
active task again as soon as it changes (`set_task`, or an `actions.Selection`
created with `on_change=presence.set_task`), and says goodbye with
DELETE /programs/:id on `stop()` or interpreter exit. Pure standard library and
no DCC imports.

Nothing here raises into the host or prints: an agent that is not running, or one
from before ADR-0047 that answers 404, only makes the next attempt wait.
"""

import atexit
import os
import threading
import uuid

from .client import AgentClient, AgentError, env_var

# Used until the agent answers with its own heartbeatMs.
DEFAULT_INTERVAL = 15.0
# An agent answer outside this range is not followed.
MIN_INTERVAL = 1.0
MAX_INTERVAL = 300.0
# An agent without /programs (404) is asked again rarely, in case it is updated while the program runs.
OLD_AGENT_INTERVAL = 300.0
# Short calls: the agent is on this machine, and stop() runs on the host's UI thread.
_TIMEOUT = 2.0


def _env_project():
    value = env_var("PROJECT_ID")
    try:
        project = int(value) if value else None
    except ValueError:
        return None
    return project if project and project > 0 else None


def _clean(value):
    """Text of at most 64 characters without control characters, or None (the agent's limits)."""
    if value is None:
        return None
    text = "".join(ch for ch in str(value) if ch >= " " and ch != "\x7f").strip()[:64]
    return text or None


def _task(task):
    """(type, id) the agent accepts (a type of 1-64 characters, a positive int id), or None."""
    try:
        if not task or task[1] is None or isinstance(task[1], bool):
            return None
        entity_type, record_id = str(task[0] or ""), int(task[1])
    except (TypeError, ValueError, IndexError):
        return None
    if record_id <= 0 or not entity_type or entity_type != _clean(entity_type):
        return None
    return (entity_type, record_id)


_version = _clean


class Presence:
    """One program session, registered with the agent while it runs."""

    # Bounds for the agent's heartbeatMs (tests lower the minimum).
    min_interval = MIN_INTERVAL
    max_interval = MAX_INTERVAL

    def __init__(self, program, version=None, make_client=None, pid=None, interval=DEFAULT_INTERVAL):
        self.id = uuid.uuid4().hex
        self.program = program
        self.version = _version(version)
        self.pid = os.getpid() if pid is None else pid
        # A client per call: the agent may start, or restart on another port, while the program runs.
        self._make_client = make_client or (lambda: AgentClient(timeout=_TIMEOUT))
        self._interval = interval
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stopping = False
        self._thread = None
        # The task and project this program was started for; a malformed variable is ignored, never raised.
        self._task = _task((env_var("TASK_TYPE"), env_var("TASK_ID")))
        self._project = _env_project()
        # The last answer: True registered, False refused or unreachable, None not asked yet. For tests and panels.
        self.registered = None
        # Whether the agent ever accepted this session: then stop() says goodbye even after a failed heartbeat.
        self._known = False

    def body(self):
        """What POST /programs sends. The agent replaces the project with the task's when its cache has the task."""
        with self._lock:
            task, project = self._task, self._project
        body = {"id": self.id, "program": self.program, "pid": self.pid}
        if self.version:
            body["version"] = self.version
        if task:
            body["task"] = {"type": task[0], "id": task[1]}
        if project:
            body["project"] = project
        return body

    def start(self):
        """Registers now and keeps the registration alive. Calling it again does nothing."""
        with self._lock:
            if self._thread is not None or self._stopping:
                return self
            self._thread = threading.Thread(target=self._run, name="coreline-presence", daemon=True)
        atexit.register(self.stop)
        self._thread.start()
        return self

    def set_task(self, task):
        """The task the panel acts on, (type, id) or None. A change is sent at once."""
        task = _task(task)
        with self._lock:
            if task == self._task:
                return
            self._task = task
        self._wake.set()

    def stop(self, timeout=2 * _TIMEOUT + 1):
        """Says goodbye to the agent. Safe to call twice and from atexit."""
        with self._lock:
            if self._stopping:
                return
            self._stopping = True
            thread = self._thread
        self._wake.set()
        if thread is not None:
            # The thread sends DELETE after its last POST, so a late heartbeat cannot register it again.
            thread.join(timeout)
        try:
            atexit.unregister(self.stop)
        except Exception:
            pass

    def _beat(self):
        """One POST /programs. Returns the seconds until the next one."""
        try:
            answer = self._make_client().register_program(self.body())
        except AgentError as e:
            self.registered = False
            return OLD_AGENT_INTERVAL if e.status == 404 else self._interval
        except Exception:
            self.registered = False
            return self._interval
        self.registered = True
        self._known = True
        every = answer.get("heartbeatMs") if isinstance(answer, dict) else None
        if isinstance(every, (int, float)) and not isinstance(every, bool):
            self._interval = min(max(every / 1000.0, self.min_interval), self.max_interval)
        return self._interval

    def _run(self):
        while True:
            with self._lock:
                if self._stopping:
                    break
            wait = self._beat()
            self._wake.wait(wait)
            self._wake.clear()
        if self._known:
            try:
                self._make_client().unregister_program(self.id)
            except Exception:
                pass


# One presence per process. Hosts call these instead of keeping a Presence themselves.
_current = None
_current_lock = threading.Lock()


def connect(program, version=None):
    """Starts this process's presence once and returns it. `version` may be a callable; if it raises, no version is sent."""
    global _current
    with _current_lock:
        if _current is None:
            if callable(version):
                try:
                    version = version()
                except Exception:
                    version = None
            try:
                _current = Presence(program, version).start()
            except Exception:
                # Reporting the program is never worth failing the plugin's start.
                return None
        return _current


def disconnect():
    """Says goodbye (plugin unloaded). A later `connect` registers a new session."""
    global _current
    with _current_lock:
        current, _current = _current, None
    if current is not None:
        current.stop()


def task_changed(task):
    """For `actions.Selection(on_change=presence.task_changed)`: forwards the task to this process's presence."""
    current = _current
    if current is not None:
        current.set_task(task)
