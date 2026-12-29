"""Coreline dock for Substance Painter. Widgets call integrations/common/coreline_common only."""

import os
import sys

# integrations/common, from this file (through the startup symlink), so Painter does not depend on the cwd.
# Appended, and it holds only the uniquely named coreline_common package, so it shadows nothing.
_common = os.path.normpath(os.path.join(os.path.dirname(os.path.realpath(os.path.abspath(__file__))), "..", "common"))
if _common not in sys.path:
    sys.path.append(_common)

import substance_painter.project  # noqa: E402
import substance_painter.ui  # noqa: E402

try:
    from PySide6 import QtCore, QtWidgets
except ImportError:
    from PySide2 import QtCore, QtWidgets

from coreline_common import actions, presence, strings  # noqa: E402
from coreline_common.client import AgentClient  # noqa: E402
from coreline_common.host import LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE  # noqa: E402
from coreline_common.strings import text  # noqa: E402

_TYPE_ROLE = QtCore.Qt.UserRole
_ID_ROLE = QtCore.Qt.UserRole + 1
_widgets = []


class PainterHost:
    """Project open/save. Method names are the Painter project API.

    Painter work is mostly on assets, so a task with no shot or asset link uses
    the asset templates.
    """

    app_key = "substance_painter"
    ext = "spp"
    work_template = WORK_TEMPLATE
    publish_template = PUBLISH_TEMPLATE
    link_types = LINK_TYPES
    default_link = "asset"

    def current_path(self):
        project = substance_painter.project
        if not project.is_open():
            return None
        return project.file_path() or None

    def has_unsaved_changes(self):
        project = substance_painter.project
        return bool(project.is_open() and project.needs_saving())

    def open_file(self, path):
        # project.open raises ProjectError while another project is open. actions.open_task
        # already refused a project with unsaved changes, so closing it loses nothing.
        project = substance_painter.project
        if project.is_open():
            project.close()
        project.open(path)

    def save(self):
        # save() throws when the project has no file. Publish then reports
        # "Save the scene first (Save version)" from the shared action.
        project = substance_painter.project
        if not project.is_open() or not project.file_path():
            return
        project.save()

    def save_as(self, path):
        substance_painter.project.save_as(path)


def _qt_locale():
    """The program's interface language from Qt ("ru_RU"), else the system's (ADR-0121)."""
    try:
        return QtCore.QLocale().name() or strings.system_locale()
    except Exception:
        return strings.system_locale()


class CorelinePanel(QtWidgets.QWidget):
    def __init__(self):
        super().__init__()
        self.setObjectName("CorelinePanel")
        self.client = AgentClient()
        # The account's language, else Painter's; the panel is built in it (restart the plugin to switch).
        actions.choose_language(self.client, _qt_locale())
        self.setWindowTitle(text("panel.title"))
        self.host = PainterHost()
        self.selection = actions.Selection(on_change=presence.task_changed)
        self._field = None

        self.active = QtWidgets.QLabel("")
        self.active.setWordWrap(True)
        self.tasks = QtWidgets.QTableWidget(0, 3)
        self.tasks.setHorizontalHeaderLabels([text("column.name"), text("column.status"), text("column.due")])
        view = QtWidgets.QAbstractItemView
        behavior = getattr(view, "SelectRows", None)
        mode = getattr(view, "SingleSelection", None)
        triggers = getattr(view, "NoEditTriggers", None)
        self.tasks.setSelectionBehavior(behavior if behavior is not None else view.SelectionBehavior.SelectRows)
        self.tasks.setSelectionMode(mode if mode is not None else view.SelectionMode.SingleSelection)
        self.tasks.setEditTriggers(triggers if triggers is not None else view.EditTrigger.NoEditTriggers)
        self.tasks.verticalHeader().setVisible(False)
        self.tasks.horizontalHeader().setStretchLastSection(True)

        self.refresh_btn = self._button("button.refresh", "tip.refresh")
        self.use_btn = self._button("button.use", "tip.use")
        self.open_btn = self._button("button.open", "tip.open")
        self.save_btn = self._button("button.save_version", "tip.save_version")
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText(text("label.description"))
        self.publish_btn = self._button("button.publish", "tip.publish")
        self.status = QtWidgets.QComboBox()
        self.status.setToolTip(text("label.status"))
        self.hand_in_btn = self._button("button.hand_in", "tip.hand_in")
        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)
        # Disabled until there is an active task.
        self._actions = (self.open_btn, self.save_btn, self.publish_btn, self.status, self.hand_in_btn)

        layout = QtWidgets.QVBoxLayout(self)
        layout.addWidget(self.active)
        layout.addWidget(self.tasks)
        layout.addWidget(self.refresh_btn)
        layout.addWidget(self.use_btn)
        layout.addWidget(self.open_btn)
        layout.addWidget(self.save_btn)
        layout.addWidget(self.description)
        layout.addWidget(self.publish_btn)
        layout.addWidget(self.status)
        layout.addWidget(self.hand_in_btn)
        layout.addWidget(self.message)

        self.refresh_btn.clicked.connect(self._refresh)
        self.use_btn.clicked.connect(self._on_use)
        self.open_btn.clicked.connect(self._on_open)
        self.save_btn.clicked.connect(self._on_save)
        self.publish_btn.clicked.connect(self._on_publish)
        self.hand_in_btn.clicked.connect(self._on_hand_in)
        self._refresh()

    def _refresh(self):
        """Task list and active task again, with a fresh client (the agent may have started since)."""
        self.client = AgentClient()
        self._load_tasks(show_message=True)
        self._show_active()

    def _button(self, label, tip):
        button = QtWidgets.QPushButton(text(label))
        button.setToolTip(text(tip))
        return button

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
            result = actions.list_tasks(self.client)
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

    def _show_active(self):
        """Resolve the task the actions use, show it, load its statuses, and enable the actions."""
        try:
            result = actions.active_task(self.client, self.selection)
        except Exception as exc:
            result = {"task": None, "message": str(exc)}
        self.active.setText(result.get("message") or "")
        self._field = result.get("field")
        self.status.clear()
        for status in result.get("statuses") or []:
            if isinstance(status, dict) and status.get("key"):
                self.status.addItem(status.get("label") or status["key"], status["key"])
        enabled = result.get("task") is not None
        for widget in self._actions:
            widget.setEnabled(enabled)
        if result.get("status_message"):
            self.message.setText(result["status_message"])

    def _on_use(self):
        if self.tasks.rowCount() == 0:
            # Nothing listed yet (the agent was not reachable): load instead.
            self._refresh()
            return
        picked = self._selected()
        if not picked or picked[0] is None or picked[1] is None:
            self.message.setText(text("task.pick_row"))
            return
        result = self._call(lambda: actions.use_task(self.client, self.selection, picked[0], picked[1]))
        if result and result.get("ok"):
            self._show_active()

    def _on_open(self):
        self._call(lambda: actions.open_task(self.client, self.host, self.selection))

    def _on_save(self):
        self._call(lambda: actions.save_version(self.client, self.host, self.selection))

    def _on_publish(self):
        note = self.description.text().strip()
        self._call(lambda: actions.publish(self.client, self.host, self.selection, note or None))

    def _on_hand_in(self):
        key = self.status.currentData()
        result = self._call(lambda: actions.hand_in(self.client, self.selection, self._field, key))
        if result and result.get("ok"):
            kept = self.message.text()
            self._load_tasks(show_message=False)
            self.message.setText(kept)


def _painter_version():
    import substance_painter.application
    return substance_painter.application.version()


def start_plugin():
    # This Painter in Coreline Deck's connected programs (ADR-0047), before the panel picks a task.
    presence.connect("substance_painter", _painter_version)
    panel = CorelinePanel()
    substance_painter.ui.add_dock_widget(panel)
    _widgets.append(panel)


def close_plugin():
    for widget in _widgets:
        substance_painter.ui.delete_ui_element(widget)
    _widgets.clear()
    presence.disconnect()
