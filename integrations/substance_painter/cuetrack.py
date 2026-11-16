"""Cuetrack dock for Substance Painter. Widgets call integrations/common/actions.py only."""

import os
import sys

# integrations/common, from this file, so Painter does not depend on the process cwd.
_common = os.path.normpath(os.path.join(os.path.dirname(os.path.realpath(os.path.abspath(__file__))), "..", "common"))
if _common not in sys.path:
    sys.path.insert(0, _common)

import substance_painter.project
import substance_painter.ui

try:
    from PySide6 import QtCore, QtWidgets
except ImportError:
    from PySide2 import QtCore, QtWidgets

from actions import Selection, hand_in, list_tasks, open_task, publish, save_version, status_choices, use_task
from client import AgentClient

_TYPE_ROLE = QtCore.Qt.UserRole
_ID_ROLE = QtCore.Qt.UserRole + 1
_widgets = []


class PainterHost:
    """Project open/save. Method names are the Painter project API."""

    app_key = "substance_painter"
    ext = "spp"
    work_template = "shot_work"
    publish_template = "shot_publish"

    def current_path(self):
        project = substance_painter.project
        if not project.is_open():
            return None
        return project.file_path() or None

    def open_file(self, path):
        # project.open raises ProjectError while another project is open.
        project = substance_painter.project
        if project.is_open():
            project.close()
        project.open(path)

    def save(self):
        # save() throws when the project has no file. Publish then misses
        # "Save the scene first (Save version)" from the shared action.
        project = substance_painter.project
        if not project.is_open() or not project.file_path():
            return
        project.save()

    def save_as(self, path):
        substance_painter.project.save_as(path)


class CuetrackPanel(QtWidgets.QWidget):
    def __init__(self):
        super().__init__()
        self.setObjectName("CuetrackPanel")
        self.setWindowTitle("Cuetrack")
        self.client = AgentClient()
        self.host = PainterHost()
        self.selection = Selection()

        self.tasks = QtWidgets.QTableWidget(0, 3)
        self.tasks.setHorizontalHeaderLabels(["Name", "Status", "Due"])
        view = QtWidgets.QAbstractItemView
        behavior = getattr(view, "SelectRows", None)
        mode = getattr(view, "SingleSelection", None)
        triggers = getattr(view, "NoEditTriggers", None)
        self.tasks.setSelectionBehavior(behavior if behavior is not None else view.SelectionBehavior.SelectRows)
        self.tasks.setSelectionMode(mode if mode is not None else view.SelectionMode.SingleSelection)
        self.tasks.setEditTriggers(triggers if triggers is not None else view.EditTrigger.NoEditTriggers)
        self.tasks.verticalHeader().setVisible(False)
        self.tasks.horizontalHeader().setStretchLastSection(True)
        self.tasks.itemSelectionChanged.connect(self._on_row)

        self.use_btn = QtWidgets.QPushButton("Use")
        self.open_btn = QtWidgets.QPushButton("Open")
        self.save_btn = QtWidgets.QPushButton("Save version")
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText("Description")
        self.publish_btn = QtWidgets.QPushButton("Publish")
        self.status = QtWidgets.QComboBox()
        self.hand_in_btn = QtWidgets.QPushButton("Hand in")
        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)

        layout = QtWidgets.QVBoxLayout(self)
        layout.addWidget(self.tasks)
        layout.addWidget(self.use_btn)
        layout.addWidget(self.open_btn)
        layout.addWidget(self.save_btn)
        layout.addWidget(self.description)
        layout.addWidget(self.publish_btn)
        layout.addWidget(self.status)
        layout.addWidget(self.hand_in_btn)
        layout.addWidget(self.message)

        self.use_btn.clicked.connect(self._on_use)
        self.open_btn.clicked.connect(self._on_open)
        self.save_btn.clicked.connect(self._on_save)
        self.publish_btn.clicked.connect(self._on_publish)
        self.hand_in_btn.clicked.connect(self._on_hand_in)
        self._load_tasks(show_message=True)

    def _call(self, fn):
        try:
            result = fn()
        except Exception as exc:
            self.message.setText(str(exc))
            return None
        self.message.setText(result.get("message") or "")
        return result

    def _selected(self):
        row = self.tasks.currentRow()
        item = self.tasks.item(row, 0) if row >= 0 else None
        if item is None:
            return None
        return item.data(_TYPE_ROLE), item.data(_ID_ROLE)

    def _load_tasks(self, show_message):
        try:
            result = list_tasks(self.client)
        except Exception as exc:
            self.message.setText(str(exc))
            return
        self.tasks.setRowCount(0)
        for task in result.get("tasks") or []:
            row = self.tasks.rowCount()
            self.tasks.insertRow(row)
            for col, value in enumerate((task.get("name"), task.get("status"), task.get("due"))):
                cell = QtWidgets.QTableWidgetItem("" if value is None else str(value))
                if col == 0:
                    cell.setData(_TYPE_ROLE, task.get("type"))
                    cell.setData(_ID_ROLE, task.get("id"))
                self.tasks.setItem(row, col, cell)
        if show_message or not result.get("ok"):
            self.message.setText(result.get("message") or "")

    def _load_statuses(self, entity_type):
        if not entity_type:
            return
        try:
            result = status_choices(self.client, entity_type)
        except Exception as exc:
            self.message.setText(str(exc))
            return
        self.status.clear()
        if not result.get("ok"):
            self.message.setText(result.get("message") or "")
            return
        for status in result.get("statuses") or []:
            self.status.addItem(status.get("label") or status.get("key") or "", status.get("key"))

    def _on_row(self):
        picked = self._selected()
        if picked and picked[0]:
            self._load_statuses(picked[0])

    def _on_use(self):
        picked = self._selected()
        if not picked or picked[0] is None or picked[1] is None:
            self.message.setText("Select a task")
            return
        result = self._call(lambda: use_task(self.client, self.selection, picked[0], picked[1]))
        if result and result.get("ok"):
            kept = self.message.text()
            self._load_statuses(picked[0])
            if self.message.text() == kept or not self.message.text():
                self.message.setText(kept)

    def _on_open(self):
        self._call(lambda: open_task(self.client, self.host, self.selection))

    def _on_save(self):
        self._call(lambda: save_version(self.client, self.host, self.selection))

    def _on_publish(self):
        text = self.description.text().strip()
        self._call(lambda: publish(self.client, self.host, self.selection, text or None))

    def _on_hand_in(self):
        key = self.status.currentData()
        result = self._call(lambda: hand_in(self.client, self.selection, key))
        if result and result.get("ok"):
            kept = self.message.text()
            self._load_tasks(show_message=False)
            self.message.setText(kept)


def start_plugin():
    panel = CuetrackPanel()
    substance_painter.ui.add_dock_widget(panel)
    _widgets.append(panel)


def close_plugin():
    for widget in _widgets:
        substance_painter.ui.delete_ui_element(widget)
    _widgets.clear()
