"""Coreline Python Panel for Houdini.

Host preferences are the constants below. "{link}" in a template becomes the
task's linked entity type (shot or asset), so asset tasks use the asset
templates without a second code path. HTTP goes through integrations/common.
"""

import os
import sys

# integrations/common, from this file, so Houdini's cwd does not matter.
# Appended, and it holds only the uniquely named coreline_common package, so it shadows nothing.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
if _COMMON not in sys.path:
    sys.path.append(_COMMON)

from coreline_common import actions  # noqa: E402
from coreline_common import presence  # noqa: E402
from coreline_common import strings  # noqa: E402
from coreline_common import client  # noqa: E402
from coreline_common.host import LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE  # noqa: E402
from coreline_common.strings import text  # noqa: E402

# Editable host preferences.
APP_KEY = "houdini"
EXT = "hip"
WORK = WORK_TEMPLATE
PUBLISH = PUBLISH_TEMPLATE
LINKS = LINK_TYPES
DEFAULT_LINK = "shot"

# Qt.UserRole. PySide6 moved the enum; the integer did not change.
_USER_ROLE = 256

try:
    from hutil.Qt import QtCore, QtWidgets
except ImportError:
    try:
        from PySide2 import QtCore, QtWidgets
    except ImportError:
        from PySide6 import QtCore, QtWidgets


def _qt_locale():
    """The program's interface language from Qt ("ru_RU"), else the system's (ADR-0121)."""
    try:
        return QtCore.QLocale().name() or strings.system_locale()
    except Exception:
        return strings.system_locale()


def _enum(owner, name, group):
    """PySide2 keeps enum members on the class. PySide6 nests them."""
    value = getattr(owner, name, None)
    if value is not None and not isinstance(value, type):
        return value
    return getattr(getattr(owner, group), name)


class HoudiniHost(object):
    """The file operations. Everything else is actions.py."""

    app_key = APP_KEY
    ext = EXT
    work_template = WORK
    publish_template = PUBLISH
    link_types = LINKS
    default_link = DEFAULT_LINK

    def current_path(self):
        import hou
        # path() is absolute even when the scene has never been saved.
        if hou.hipFile.isNewFile():
            return None
        path = hou.hipFile.path()
        return path or None

    def has_unsaved_changes(self):
        import hou
        return bool(hou.hipFile.hasUnsavedChanges())

    def open_file(self, path):
        import hou
        # actions.open_task already refused unsaved changes, so the prompt has nothing to protect.
        hou.hipFile.load(path, suppress_save_prompt=True)

    def save(self):
        import hou
        # An unnamed hip has nothing to save in place. publish then reports
        # "Save the scene first (Save version)" from current_path().
        if hou.hipFile.isNewFile():
            return
        hou.hipFile.save()

    def save_as(self, path):
        import hou
        # file_name saves to that path and makes it the current scene (Save As).
        hou.hipFile.save(file_name=path)


def _houdini_version():
    import hou
    return hou.applicationVersionString()


def _cell(value):
    if value is None:
        return ""
    return str(value)


class CorelinePanel(QtWidgets.QWidget):
    """Active task, task list, then Use, Open, Save version, Publish, status, Hand in."""

    def __init__(self, parent=None):
        QtWidgets.QWidget.__init__(self, parent)
        self.setObjectName("coreline")
        self.client = client.AgentClient()
        # The account's language, else Houdini's; the panel is built in it (reopen it to switch).
        actions.choose_language(self.client, _qt_locale())
        self.setWindowTitle(text("panel.title"))
        # Houdini is reported at start (coreline_startup.py); this keeps the same session, or starts one if that did not run.
        presence.connect("houdini", _houdini_version)
        self.selection = actions.Selection(on_change=presence.task_changed)
        self.host = HoudiniHost()
        self._rows = []
        self._field = None

        layout = QtWidgets.QVBoxLayout(self)
        self.active = QtWidgets.QLabel("")
        self.active.setWordWrap(True)
        layout.addWidget(self.active)
        self.tasks = QtWidgets.QTreeWidget()
        self.tasks.setHeaderLabels([text("column.name"), text("column.status"), text("column.due")])
        self.tasks.setRootIsDecorated(False)
        self.tasks.setSelectionMode(_enum(QtWidgets.QAbstractItemView, "SingleSelection", "SelectionMode"))
        self.tasks.setSelectionBehavior(_enum(QtWidgets.QAbstractItemView, "SelectRows", "SelectionBehavior"))
        layout.addWidget(self.tasks, 1)

        self._button(layout, "button.refresh", "tip.refresh", lambda *a: self._run(self._load))
        self._button(layout, "button.use", "tip.use", self._use)
        # Disabled until there is an active task.
        self._actions = [
            self._button(layout, "button.open", "tip.open", self._open),
            self._button(layout, "button.save_version", "tip.save_version", self._save_version),
        ]
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText(text("label.description"))
        layout.addWidget(self.description)
        self._actions.append(self._button(layout, "button.publish", "tip.publish", self._publish))
        self.status = QtWidgets.QComboBox()
        self.status.setToolTip(text("label.status"))
        layout.addWidget(self.status)
        self._actions.append(self.status)
        self._actions.append(self._button(layout, "button.hand_in", "tip.hand_in", self._hand_in))

        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)
        self.message.setTextInteractionFlags(_enum(QtCore.Qt, "TextSelectableByMouse", "TextInteractionFlag"))
        layout.addWidget(self.message)

        self._run(self._load)

    def _button(self, layout, label, tip, slot):
        button = QtWidgets.QPushButton(text(label))
        button.setToolTip(text(tip))
        button.clicked.connect(slot)
        layout.addWidget(button)
        return button

    def _show(self, result):
        message = ""
        if isinstance(result, dict) and result.get("message"):
            message = str(result.get("message"))
        self.message.setText(message)

    def _run(self, fn):
        try:
            result = fn()
        except Exception as exc:
            self._show({"ok": False, "message": str(exc)})
            return None
        self._show(result)
        return result

    def _task_from_item(self, item):
        if item is None:
            return None
        index = item.data(0, _USER_ROLE)
        if isinstance(index, int) and not isinstance(index, bool) and 0 <= index < len(self._rows):
            return self._rows[index]
        return None

    def _current_task(self):
        return self._task_from_item(self.tasks.currentItem())

    def _reload_tasks(self):
        result = actions.list_tasks(self.client)
        self.tasks.blockSignals(True)
        self.tasks.clear()
        self._rows = []
        for task in result.get("tasks") or []:
            self._rows.append(task)
            item = QtWidgets.QTreeWidgetItem([
                _cell(task.get("name")),
                _cell(task.get("status")),
                _cell(task.get("due")),
            ])
            item.setData(0, _USER_ROLE, len(self._rows) - 1)
            self.tasks.addTopLevelItem(item)
        self.tasks.blockSignals(False)
        return result

    def _select_task(self, entity_type, record_id):
        for index, task in enumerate(self._rows):
            if task.get("type") == entity_type and task.get("id") == record_id:
                self.tasks.setCurrentItem(self.tasks.topLevelItem(index))
                return

    def _show_active(self):
        """Resolve the task the actions use, show it, load its statuses, and enable the actions."""
        result = actions.active_task(self.client, self.selection)
        self.active.setText(str(result.get("message") or ""))
        self._field = result.get("field")
        self.status.clear()
        for status in result.get("statuses") or []:
            if not isinstance(status, dict) or not status.get("key"):
                continue
            self.status.addItem(str(status.get("label") or status["key"]), status["key"])
        enabled = result.get("task") is not None
        for widget in self._actions:
            widget.setEnabled(enabled)
        if result.get("status_message"):
            self._show({"ok": False, "message": result["status_message"]})
        return result

    def _load(self, *args):
        """Task list and active task, with a fresh client (the agent may have started since). Also Refresh."""
        self.client = client.AgentClient()
        listed = self._reload_tasks()
        active = self._show_active()
        current = self.selection.task
        if current:
            self._select_task(current[0], current[1])
        lines = [listed.get("message"), active.get("status_message")]
        return dict(listed, message="\n".join(str(line) for line in lines if line))

    def _use(self, *args):
        if not self._rows:
            # Nothing listed yet (the agent was not reachable): load instead.
            self._run(self._load)
            return
        task = self._current_task()
        if not task or task.get("type") is None or task.get("id") is None:
            self._show({"ok": False, "message": text("task.pick_row")})
            return
        result = self._run(lambda: actions.use_task(self.client, self.selection, task["type"], task["id"]))
        if result and result.get("ok"):
            self._show_active()

    def _open(self, *args):
        self._run(lambda: actions.open_task(self.client, self.host, self.selection))

    def _save_version(self, *args):
        self._run(lambda: actions.save_version(self.client, self.host, self.selection))

    def _publish(self, *args):
        note = self.description.text().strip()
        self._run(lambda: actions.publish(self.client, self.host, self.selection, note or None))

    def _hand_in(self, *args):
        key = self.status.currentData()
        result = self._run(lambda: actions.hand_in(self.client, self.selection, self._field, key))
        if not result or not result.get("ok"):
            return
        current = self.selection.task
        listed = self._reload_tasks()
        if not listed.get("ok"):
            self._show(listed)
            return
        if current:
            self._select_task(current[0], current[1])


def onCreateInterface():
    """Houdini Python Panel entry. Returns the root widget."""
    return CorelinePanel()


_open_panels = []


def show():
    """Shelf entry: the same panel in a floating window."""
    import hou
    widget = onCreateInterface()
    parent = hou.ui.mainQtWindow()
    flag = _enum(QtCore.Qt, "Window", "WindowType")
    if parent is not None:
        widget.setParent(parent, flag)
    widget.setWindowTitle(text("panel.title"))
    widget.resize(420, 560)
    widget.show()
    _open_panels.append(widget)
    return widget
