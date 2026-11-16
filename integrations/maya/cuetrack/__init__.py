"""Cuetrack panel for Maya. Draws the window and saves files. Actions live in integrations/common."""

import os
import sys

import maya.cmds as cmds

# integrations/common, from this file's location, so Maya does not depend on the process cwd.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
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

# Seat preferences. Point these at asset templates if needed; there is no second code path.
APP_KEY = "maya"
EXT = "ma"
WORK_TEMPLATE = "shot_work"
PUBLISH_TEMPLATE = "shot_publish"

_WINDOW = "cuetrackMayaWindow"
_SHELF = "Cuetrack"
_selection = Selection()
_tasks = []
_statuses = []
_ui = {}


class MayaHost(object):
    """cmds file operations. Preferences are the module constants above."""

    def __init__(self):
        self.app_key = APP_KEY
        self.ext = EXT
        self.work_template = WORK_TEMPLATE
        self.publish_template = PUBLISH_TEMPLATE

    def current_path(self):
        scene = cmds.file(query=True, sceneName=True)
        return scene or None

    def open_file(self, path):
        cmds.file(path, open=True, force=True)

    def save(self):
        # Untitled scenes have no path. publish() then reports "Save the scene first (Save version)".
        if not self.current_path():
            return
        cmds.file(save=True)

    def save_as(self, path):
        cmds.file(rename=path)
        cmds.file(save=True, type="mayaAscii")


def _client():
    return AgentClient()


def _host():
    return MayaHost()


def _set_message(message):
    control = _ui.get("message")
    if not control or not cmds.scrollField(control, exists=True):
        return
    cmds.scrollField(control, edit=True, text="" if message is None else str(message))


def _call(fn):
    try:
        result = fn()
    except Exception as exc:
        _set_message(str(exc))
        return None
    if isinstance(result, dict):
        _set_message(result.get("message"))
    return result


def _task_label(task):
    def cell(value):
        return "" if value is None else str(value)

    return "%s    %s    %s" % (cell(task.get("name")), cell(task.get("status")), cell(task.get("due")))


def _fill_tasks(tasks):
    global _tasks
    _tasks = list(tasks)
    control = _ui["tasks"]
    cmds.textScrollList(control, edit=True, removeAll=True)
    for task in _tasks:
        cmds.textScrollList(control, edit=True, append=_task_label(task))


def _selected_task():
    if not _tasks or "tasks" not in _ui:
        return None
    picked = cmds.textScrollList(_ui["tasks"], query=True, selectIndexedItem=True) or []
    if not picked:
        return None
    index = int(picked[0]) - 1
    if index < 0 or index >= len(_tasks):
        return None
    return _tasks[index]


def _rebuild_statuses():
    menu = _ui["status"]
    for item in cmds.optionMenu(menu, query=True, itemListLong=True) or []:
        cmds.deleteUI(item)
    for status in _statuses:
        label = status.get("label")
        if not label:
            label = status.get("key") or ""
        cmds.menuItem(parent=menu, label=str(label))


def _load_statuses(entity_type):
    global _statuses
    try:
        result = status_choices(_client(), entity_type)
    except Exception as exc:
        _statuses = []
        _rebuild_statuses()
        _set_message(str(exc))
        return False
    _statuses = list(result.get("statuses") or [])
    _rebuild_statuses()
    if not result.get("ok"):
        _set_message(result.get("message"))
        return False
    return True


def _status_key():
    if not _statuses or "status" not in _ui:
        return None
    if not cmds.optionMenu(_ui["status"], query=True, numberOfItems=True):
        return None
    index = cmds.optionMenu(_ui["status"], query=True, select=True)
    if index < 1 or index > len(_statuses):
        return None
    return _statuses[index - 1].get("key")


def _entity_type():
    task = _selected_task()
    if task and task.get("type"):
        return task.get("type")
    if _tasks and _tasks[0].get("type"):
        return _tasks[0].get("type")
    if _selection.task and _selection.task[0]:
        return _selection.task[0]
    return None


def _load_tasks():
    try:
        result = list_tasks(_client())
    except Exception as exc:
        _set_message(str(exc))
        return
    _fill_tasks(result.get("tasks") or [])
    if not result.get("ok"):
        _set_message(result.get("message"))
        return
    entity_type = _entity_type()
    if entity_type and not _load_statuses(entity_type):
        return
    _set_message(result.get("message"))


def _on_pick(*_args):
    entity_type = _entity_type()
    if entity_type:
        _load_statuses(entity_type)


def _on_use(*_args):
    task = _selected_task()
    if not task or not task.get("type") or task.get("id") is None:
        _set_message("No task selected")
        return
    result = _call(lambda: use_task(_client(), _selection, task["type"], task["id"]))
    if result and result.get("ok"):
        _load_statuses(task["type"])


def _on_open(*_args):
    _call(lambda: open_task(_client(), _host(), _selection))


def _on_save_version(*_args):
    _call(lambda: save_version(_client(), _host(), _selection))


def _on_publish(*_args):
    description = cmds.textField(_ui["description"], query=True, text=True).strip()
    _call(lambda: publish(_client(), _host(), _selection, description or None))


def _on_hand_in(*_args):
    _call(lambda: hand_in(_client(), _selection, _status_key()))


def _build():
    cmds.window(_WINDOW, title="Cuetrack", widthHeight=(420, 480))
    cmds.columnLayout(adjustableColumn=True, columnOffset=("both", 8), rowSpacing=6)
    cmds.text(label="Tasks")
    _ui["tasks"] = cmds.textScrollList(numberOfRows=10, allowMultiSelection=False, selectCommand=_on_pick)
    cmds.button(label="Use", command=_on_use)
    cmds.button(label="Open", command=_on_open)
    cmds.button(label="Save version", command=_on_save_version)
    _ui["description"] = cmds.textField(annotation="Optional description for Publish")
    cmds.button(label="Publish", command=_on_publish)
    _ui["status"] = cmds.optionMenu()
    cmds.button(label="Hand in", command=_on_hand_in)
    _ui["message"] = cmds.scrollField(editable=False, wordWrap=True, height=64, text="")
    cmds.showWindow(_WINDOW)


def show(*_args):
    """Open the Cuetrack window and list tasks."""
    if cmds.window(_WINDOW, exists=True):
        cmds.showWindow(_WINDOW)
    else:
        _build()
    _load_tasks()


def install_shelf():
    """Add one shelf button that opens the panel. Safe to call on every startup."""
    try:
        if cmds.about(batch=True):
            return
        parent = "ShelfLayout"
        if not cmds.shelfLayout(parent, exists=True):
            return
        if not cmds.shelfLayout(_SHELF, exists=True):
            cmds.shelfLayout(_SHELF, parent=parent)
        else:
            for child in cmds.shelfLayout(_SHELF, query=True, childArray=True) or []:
                try:
                    label = cmds.shelfButton(child, query=True, label=True)
                except RuntimeError:
                    continue
                if label == "Cuetrack":
                    return
        cmds.shelfButton(
            parent=_SHELF,
            label="Cuetrack",
            annotation="Open the Cuetrack panel",
            command="import cuetrack; cuetrack.show()",
            sourceType="python",
        )
    except RuntimeError:
        return
