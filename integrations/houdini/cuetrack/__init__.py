"""Cuetrack Python Panel for Houdini.

Host preferences are the four constants below. Asset templates are another
value there, not a second code path. HTTP goes through integrations/common.
"""

import os
import sys

# integrations/common, from this file, so Houdini's cwd does not matter.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
if _COMMON not in sys.path:
    sys.path.insert(0, _COMMON)

import actions
import client

# Editable host preferences.
APP_KEY = "houdini"
EXT = "hip"
WORK_TEMPLATE = "shot_work"
PUBLISH_TEMPLATE = "shot_publish"

# Qt.UserRole. PySide6 moved the enum; the integer did not change.
_USER_ROLE = 256

try:
    from hutil.Qt import QtCore, QtWidgets
except ImportError:
    try:
        from PySide2 import QtCore, QtWidgets
    except ImportError:
        from PySide6 import QtCore, QtWidgets


def _enum(owner, name, group):
    """PySide2 keeps enum members on the class. PySide6 nests them."""
    value = getattr(owner, name, None)
    if value is not None and not isinstance(value, type):
        return value
    return getattr(getattr(owner, group), name)


class HoudiniHost(object):
    """The four file operations. Everything else is actions.py."""

    app_key = APP_KEY
    ext = EXT
    work_template = WORK_TEMPLATE
    publish_template = PUBLISH_TEMPLATE

    def current_path(self):
        import hou
        # path() is absolute even when the scene has never been saved.
        if hou.hipFile.isNewFile():
            return None
        path = hou.hipFile.path()
        return path or None

    def open_file(self, path):
        import hou
        hou.hipFile.load(path)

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


def _cell(value):
    if value is None:
        return ""
    return str(value)


class CuetrackPanel(QtWidgets.QWidget):
    """Task list, then Use, Open, Save version, Publish, status, Hand in."""

    def __init__(self, parent=None):
        QtWidgets.QWidget.__init__(self, parent)
        self.setObjectName("cuetrack")
        self.setWindowTitle("Cuetrack")
        self.client = client.AgentClient()
        self.selection = actions.Selection()
        self.host = HoudiniHost()
        self._rows = []
        self._status_type = None

        layout = QtWidgets.QVBoxLayout(self)
        self.tasks = QtWidgets.QTreeWidget()
        self.tasks.setHeaderLabels(["Name", "Status", "Due"])
        self.tasks.setRootIsDecorated(False)
        self.tasks.setSelectionMode(_enum(QtWidgets.QAbstractItemView, "SingleSelection", "SelectionMode"))
        self.tasks.setSelectionBehavior(_enum(QtWidgets.QAbstractItemView, "SelectRows", "SelectionBehavior"))
        self.tasks.currentItemChanged.connect(self._on_task_changed)
        layout.addWidget(self.tasks, 1)

        self._button(layout, "Use", self._use)
        self._button(layout, "Open", self._open)
        self._button(layout, "Save version", self._save_version)
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText("Description")
        layout.addWidget(self.description)
        self._button(layout, "Publish", self._publish)
        self.status = QtWidgets.QComboBox()
        layout.addWidget(self.status)
        self._button(layout, "Hand in", self._hand_in)

        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)
        self.message.setTextInteractionFlags(_enum(QtCore.Qt, "TextSelectableByMouse", "TextInteractionFlag"))
        layout.addWidget(self.message)

        self._load()

    def _button(self, layout, label, slot):
        button = QtWidgets.QPushButton(label)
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

    def _fill_statuses(self, entity_type):
        if not entity_type:
            return
        if entity_type == self._status_type and self.status.count():
            return
        self.status.clear()
        result = actions.status_choices(self.client, entity_type)
        if not result.get("ok"):
            self._status_type = None
            self._show(result)
            return
        for status in result.get("statuses") or []:
            if not isinstance(status, dict):
                continue
            key = status.get("key")
            if not key:
                continue
            label = status.get("label") or key
            self.status.addItem(str(label), key)
        self._status_type = entity_type

    def _on_task_changed(self, current, previous):
        task = self._task_from_item(current)
        if task and task.get("type"):
            self._fill_statuses(task.get("type"))

    def _load(self):
        listed = self._reload_tasks()
        self._show(listed)
        if listed.get("ok") and self.tasks.topLevelItemCount():
            self.tasks.setCurrentItem(self.tasks.topLevelItem(0))

    def _use(self, *args):
        task = self._current_task()
        if not task or task.get("type") is None or task.get("id") is None:
            self._show({"ok": False, "message": "Select a task"})
            return
        result = self._run(lambda: actions.use_task(self.client, self.selection, task["type"], task["id"]))
        if result and result.get("ok"):
            self._fill_statuses(task["type"])

    def _open(self, *args):
        self._run(lambda: actions.open_task(self.client, self.host, self.selection))

    def _save_version(self, *args):
        self._run(lambda: actions.save_version(self.client, self.host, self.selection))

    def _publish(self, *args):
        text = self.description.text().strip()
        description = text or None
        self._run(lambda: actions.publish(self.client, self.host, self.selection, description))

    def _hand_in(self, *args):
        key = self.status.currentData()
        result = self._run(lambda: actions.hand_in(self.client, self.selection, key))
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
    return CuetrackPanel()


_open_panels = []


def show():
    """Shelf entry: the same panel in a floating window."""
    import hou
    widget = onCreateInterface()
    parent = hou.ui.mainQtWindow()
    flag = _enum(QtCore.Qt, "Window", "WindowType")
    if parent is not None:
        widget.setParent(parent, flag)
    widget.setWindowTitle("Cuetrack")
    widget.resize(420, 560)
    widget.show()
    _open_panels.append(widget)
    return widget
