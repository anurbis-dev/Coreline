"""Cuetrack dock for Substance Designer.

File operations go through the sd package API only:
SDPackageMgr.loadUserPackage, savePackage, and savePackageAs,
SDPackage.getFilePath, and the current graph from SDUIMgr.getCurrentGraph.
The current file is that graph's package. No sd call is known that makes a
package loaded by loadUserPackage become the current graph.
"""

import os
import sys

# integrations/common, next to this host, so Designer does not depend on cwd.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "common"))
if _COMMON not in sys.path:
    sys.path.insert(0, _COMMON)

from actions import (  # noqa: E402
    Selection,
    hand_in,
    list_tasks,
    open_task,
    publish,
    save_version,
    status_choices,
    use_task,
)
from client import AgentClient  # noqa: E402

_selection = Selection()
_panel = None


def _qt():
    try:
        from PySide2 import QtCore, QtWidgets
    except ImportError:
        from PySide6 import QtCore, QtWidgets
    return QtCore, QtWidgets


def _user_role(QtCore):
    item_data = getattr(QtCore.Qt, "ItemDataRole", None)
    if item_data is not None and hasattr(item_data, "UserRole"):
        return int(item_data.UserRole)
    return int(QtCore.Qt.UserRole)


def _cell(value):
    if value is None or value == "":
        return "-"
    if isinstance(value, dict):
        if value.get("label"):
            return str(value["label"])
        if value.get("key"):
            return str(value["key"])
    return str(value)


class DesignerHost(object):
    """Package open/save for the shared actions. One package: the current graph's."""

    app_key = "substance_designer"
    ext = "sbs"
    work_template = "shot_work"
    publish_template = "shot_publish"

    def _application(self):
        import sd
        return sd.getContext().getSDApplication()

    def _current_package(self):
        graph = self._application().getQtForPythonUIMgr().getCurrentGraph()
        if not graph:
            return None
        return graph.getPackage()

    def current_path(self):
        package = self._current_package()
        if package is None:
            return None
        path = package.getFilePath()
        return path or None

    def open_file(self, path):
        self._application().getPackageMgr().loadUserPackage(path, updatePackages=True)

    def save(self):
        package = self._current_package()
        if package is None or not package.getFilePath():
            return
        self._application().getPackageMgr().savePackage(package)

    def save_as(self, path):
        package = self._current_package()
        if package is None:
            raise RuntimeError("No package is open")
        self._application().getPackageMgr().savePackageAs(package, path)


class _Panel(object):
    def __init__(self, dock):
        QtCore, QtWidgets = _qt()
        self.QtWidgets = QtWidgets
        self.role = _user_role(QtCore)
        self.dock = dock
        self.host = DesignerHost()
        self.client = AgentClient()
        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)
        self.tasks = QtWidgets.QTreeWidget()
        self.tasks.setHeaderLabels(["Name", "Status", "Due"])
        self.tasks.setRootIsDecorated(False)
        self.tasks.setSelectionMode(QtWidgets.QAbstractItemView.SingleSelection)
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText("Description")
        self.statuses = QtWidgets.QComboBox()
        layout = QtWidgets.QVBoxLayout()
        layout.addWidget(self.tasks)
        layout.addWidget(self._button("Use", self._use))
        layout.addWidget(self._button("Open", self._open))
        layout.addWidget(self._button("Save version", self._save_version))
        layout.addWidget(self.description)
        layout.addWidget(self._button("Publish", self._publish))
        layout.addWidget(self.statuses)
        layout.addWidget(self._button("Hand in", self._hand_in))
        layout.addWidget(self.message)
        dock.setLayout(layout)
        self.tasks.itemSelectionChanged.connect(self._statuses_for_selection)
        self._fill_tasks(True)

    def _button(self, label, slot):
        button = self.QtWidgets.QPushButton(label)
        button.clicked.connect(lambda checked=False, slot=slot: slot())
        return button

    def _show(self, result):
        if result is None:
            return
        self.message.setText(result.get("message") or "")

    def _run(self, fn):
        try:
            self._show(fn())
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as exc:
            # sd.api.apiexception.APIException extends BaseException, not Exception.
            self.message.setText(str(exc))

    def _selected(self):
        picked = self.tasks.selectedItems()
        if not picked:
            return None
        entity_type = picked[0].data(0, self.role)
        record_id = picked[0].data(0, self.role + 1)
        if entity_type is None or record_id is None:
            return None
        return (entity_type, int(record_id))

    def _fill_tasks(self, announce):
        selected = self._selected()
        result = list_tasks(self.client)
        self.tasks.blockSignals(True)
        self.tasks.clear()
        match = None
        for task in result.get("tasks") or []:
            record_id = task.get("id")
            identity = (task.get("type"), None if record_id is None else int(record_id))
            row = self.QtWidgets.QTreeWidgetItem([
                _cell(task.get("name")),
                _cell(task.get("status")),
                _cell(task.get("due")),
            ])
            row.setData(0, self.role, identity[0])
            row.setData(0, self.role + 1, identity[1])
            self.tasks.addTopLevelItem(row)
            if selected is not None and identity == selected:
                match = row
        self.tasks.blockSignals(False)
        if match is not None:
            self.tasks.setCurrentItem(match)
            match.setSelected(True)
        elif not selected:
            self.statuses.clear()
        if announce:
            self._show(result)

    def _statuses_for_selection(self):
        self.statuses.clear()
        selected = self._selected()
        if not selected:
            return
        result = status_choices(self.client, selected[0])
        if not result.get("ok"):
            self._show(result)
            return
        for status in result.get("statuses") or []:
            if not isinstance(status, dict):
                continue
            key = status.get("key")
            if not key:
                continue
            self.statuses.addItem(_cell(status.get("label") or key), key)

    def _use(self):
        selected = self._selected()
        if not selected:
            self.message.setText("Select a task")
            return
        self._run(lambda: use_task(self.client, _selection, selected[0], selected[1]))

    def _open(self):
        self._run(lambda: open_task(self.client, self.host, _selection))

    def _save_version(self):
        self._run(lambda: save_version(self.client, self.host, _selection))

    def _publish(self):
        text = self.description.text().strip()
        self._run(lambda: publish(self.client, self.host, _selection, text or None))

    def _hand_in(self):
        key = self.statuses.currentData()
        self._run(lambda: hand_in(self.client, _selection, key))
        if self.message.text() == "Status updated":
            self._fill_tasks(False)


def initializeSDPlugin():
    """Designer calls this when the plugin loads."""
    global _panel
    import sd
    ui = sd.getContext().getSDApplication().getQtForPythonUIMgr()
    dock = ui.newDockWidget(identifier="cuetrack.substance_designer", title="Cuetrack")
    _panel = _Panel(dock)


def uninitializeSDPlugin():
    """Designer calls this when the plugin unloads."""
    global _panel
    panel = _panel
    _panel = None
    if panel is not None:
        panel.dock.close()
