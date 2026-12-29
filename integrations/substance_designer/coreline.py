"""Coreline dock for Substance Designer.

File operations go through the sd package API only:
SDPackageMgr.loadUserPackage, getUserPackages, savePackage, and savePackageAs,
SDPackage.getFilePath, and the current graph from SDUIMgr.getCurrentGraph.
Designer has no call that makes a loaded package the current graph, so the
host remembers the package that Open loaded (or Save version wrote) and saves
that one. Without such a package, the current graph's package is the file.
"""

import os
import sys

# integrations/common, next to this host, so Designer does not depend on cwd.
# Appended, and it holds only the uniquely named coreline_common package, so it shadows nothing.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "common"))
if _COMMON not in sys.path:
    sys.path.append(_COMMON)

from coreline_common import actions, presence, strings  # noqa: E402
from coreline_common.client import AgentClient  # noqa: E402
from coreline_common.host import LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE  # noqa: E402
from coreline_common.strings import text  # noqa: E402

# Each task change is reported to the agent, for Coreline Deck's list of connected programs (ADR-0047).
_selection = actions.Selection(on_change=presence.task_changed)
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
    """Package open/save for the shared actions.

    Designer work is mostly on assets, so a task with no shot or asset link uses
    the asset templates.
    """

    app_key = "substance_designer"
    ext = "sbs"
    work_template = WORK_TEMPLATE
    publish_template = PUBLISH_TEMPLATE
    link_types = LINK_TYPES
    default_link = "asset"

    def __init__(self):
        # The package Open loaded or Save version wrote: the file the actions work on.
        self._package = None

    def _application(self):
        import sd
        return sd.getContext().getSDApplication()

    def _graph_package(self):
        graph = self._application().getQtForPythonUIMgr().getCurrentGraph()
        if not graph:
            return None
        return graph.getPackage()

    def _loaded(self, package):
        """True while `package` is still one of the user packages (the artist may have closed it)."""
        try:
            path = package.getFilePath()
            for other in self._application().getPackageMgr().getUserPackages():
                if other.getFilePath() == path:
                    return True
        except Exception:
            return False
        return False

    def _current_package(self):
        if self._package is not None and self._loaded(self._package):
            return self._package
        self._package = None
        return self._graph_package()

    def current_path(self):
        package = self._current_package()
        if package is None:
            return None
        path = package.getFilePath()
        return path or None

    def has_unsaved_changes(self):
        # Loading a package adds it next to the open ones and discards nothing.
        return False

    def open_file(self, path):
        self._package = self._application().getPackageMgr().loadUserPackage(path, updatePackages=True)

    def save(self):
        package = self._current_package()
        if package is None or not package.getFilePath():
            return
        self._application().getPackageMgr().savePackage(package)

    def save_as(self, path):
        package = self._current_package()
        if package is None:
            raise RuntimeError(text("error.nothing_open", app="Substance Designer"))
        self._application().getPackageMgr().savePackageAs(package, path)
        self._package = package


class _Panel(object):
    def __init__(self, dock):
        QtCore, QtWidgets = _qt()
        self.QtWidgets = QtWidgets
        self.role = _user_role(QtCore)
        self.dock = dock
        self.host = DesignerHost()
        self.client = AgentClient()
        self._field = None
        self.active = QtWidgets.QLabel("")
        self.active.setWordWrap(True)
        self.message = QtWidgets.QLabel("")
        self.message.setWordWrap(True)
        self.tasks = QtWidgets.QTreeWidget()
        self.tasks.setHeaderLabels([text("column.name"), text("column.status"), text("column.due")])
        self.tasks.setRootIsDecorated(False)
        self.tasks.setSelectionMode(QtWidgets.QAbstractItemView.SingleSelection)
        self.description = QtWidgets.QLineEdit()
        self.description.setPlaceholderText(text("label.description"))
        self.statuses = QtWidgets.QComboBox()
        self.statuses.setToolTip(text("label.status"))
        open_button = self._button("button.open", "tip.open", self._open)
        save_button = self._button("button.save_version", "tip.save_version", self._save_version)
        publish_button = self._button("button.publish", "tip.publish", self._publish)
        hand_in_button = self._button("button.hand_in", "tip.hand_in", self._hand_in)
        # Disabled until there is an active task.
        self._actions = (open_button, save_button, publish_button, self.statuses, hand_in_button)
        layout = QtWidgets.QVBoxLayout()
        layout.addWidget(self.active)
        layout.addWidget(self.tasks)
        layout.addWidget(self._button("button.refresh", "tip.refresh", lambda: self._run(self._refresh)))
        layout.addWidget(self._button("button.use", "tip.use", self._use))
        layout.addWidget(open_button)
        layout.addWidget(save_button)
        layout.addWidget(self.description)
        layout.addWidget(publish_button)
        layout.addWidget(self.statuses)
        layout.addWidget(hand_in_button)
        layout.addWidget(self.message)
        dock.setLayout(layout)
        self._refresh()

    def _refresh(self):
        """Task list and active task again, with a fresh client (the agent may have started since)."""
        self.client = AgentClient()
        self._fill_tasks(True)
        self._show_active()

    def _button(self, label, tip, slot):
        button = self.QtWidgets.QPushButton(text(label))
        button.setToolTip(text(tip))
        button.clicked.connect(lambda checked=False, slot=slot: slot())
        return button

    def _show(self, result):
        if result is None:
            return None
        self.message.setText(result.get("message") or "")
        return result

    def _run(self, fn):
        try:
            return self._show(fn())
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as exc:
            # sd.api.apiexception.APIException extends BaseException, not Exception.
            self.message.setText(str(exc))
            return None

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
        result = actions.list_tasks(self.client)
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
        if match is not None:
            self.tasks.setCurrentItem(match)
            match.setSelected(True)
        if announce:
            self._show(result)

    def _show_active(self):
        """Resolve the task the actions use, show it, load its statuses, and enable the actions."""
        result = actions.active_task(self.client, _selection)
        self.active.setText(result.get("message") or "")
        self._field = result.get("field")
        self.statuses.clear()
        for status in result.get("statuses") or []:
            if isinstance(status, dict) and status.get("key"):
                self.statuses.addItem(_cell(status.get("label") or status["key"]), status["key"])
        enabled = result.get("task") is not None
        for widget in self._actions:
            widget.setEnabled(enabled)
        if result.get("status_message"):
            self.message.setText(result["status_message"])

    def _use(self):
        if self.tasks.topLevelItemCount() == 0:
            # Nothing listed yet (the agent was not reachable): load instead.
            self._run(self._refresh)
            return
        selected = self._selected()
        if not selected:
            self.message.setText(text("task.pick_row"))
            return
        result = self._run(lambda: actions.use_task(self.client, _selection, selected[0], selected[1]))
        if result and result.get("ok"):
            self._show_active()

    def _open(self):
        self._run(lambda: actions.open_task(self.client, self.host, _selection))

    def _save_version(self):
        self._run(lambda: actions.save_version(self.client, self.host, _selection))

    def _publish(self):
        note = self.description.text().strip()
        self._run(lambda: actions.publish(self.client, self.host, _selection, note or None))

    def _hand_in(self):
        key = self.statuses.currentData()
        result = self._run(lambda: actions.hand_in(self.client, _selection, self._field, key))
        if result and result.get("ok"):
            self._fill_tasks(False)


def _designer_version():
    """Designer's version when its API has one (not every release does); None otherwise."""
    import sd
    app = sd.getContext().getSDApplication()
    get = getattr(app, "getVersion", None)
    return get() if callable(get) else None


def _qt_locale():
    """Designer's interface language from Qt ("ru_RU"), else the system's (ADR-0121)."""
    try:
        QtCore, _QtWidgets = _qt()
        return QtCore.QLocale().name() or strings.system_locale()
    except Exception:
        return strings.system_locale()


def initializeSDPlugin():
    """Designer calls this when the plugin loads."""
    global _panel
    import sd
    presence.connect("substance_designer", _designer_version)
    # The account's language, else Designer's; the panel is built in it (restart the plugin to switch).
    actions.choose_language(AgentClient(), _qt_locale())
    ui = sd.getContext().getSDApplication().getQtForPythonUIMgr()
    dock = ui.newDockWidget(identifier="coreline.substance_designer", title=text("panel.title"))
    _panel = _Panel(dock)


def uninitializeSDPlugin():
    """Designer calls this when the plugin unloads."""
    global _panel
    panel = _panel
    _panel = None
    if panel is not None:
        panel.dock.close()
    presence.disconnect()
