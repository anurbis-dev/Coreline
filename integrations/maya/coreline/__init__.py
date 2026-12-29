"""Coreline panel for Maya. Draws the window and saves files. Actions live in integrations/common/coreline_common."""

import os
import sys

import maya.cmds as cmds

# integrations/common, from this file's location, so Maya does not depend on the process cwd.
# Appended, and it holds only the uniquely named coreline_common package, so it shadows nothing.
_COMMON = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
if _COMMON not in sys.path:
    sys.path.append(_COMMON)

from coreline_common import actions, presence, strings  # noqa: E402
from coreline_common.client import AgentClient  # noqa: E402
from coreline_common.host import LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE  # noqa: E402
from coreline_common.strings import text  # noqa: E402

# Seat preferences. "{link}" in a template becomes the task's linked entity type (shot or asset).
APP_KEY = "maya"
EXT = "ma"
WORK = WORK_TEMPLATE
PUBLISH = PUBLISH_TEMPLATE
LINKS = LINK_TYPES
DEFAULT_LINK = "shot"

_WINDOW = "corelineMayaWindow"
_SHELF = "Coreline"
# Each task change is reported to the agent, for Coreline Deck's list of connected programs (ADR-0047).
_selection = actions.Selection(on_change=presence.task_changed)
_tasks = []
_active = {"task": None, "field": None, "statuses": []}
_ui = {}
_ACTION_BUTTONS = ("open", "save_version", "publish", "hand_in", "status")


class MayaHost(object):
    """cmds file operations. Preferences are the module constants above."""

    def __init__(self):
        self.app_key = APP_KEY
        self.ext = EXT
        self.work_template = WORK
        self.publish_template = PUBLISH
        self.link_types = LINKS
        self.default_link = DEFAULT_LINK

    def current_path(self):
        scene = cmds.file(query=True, sceneName=True)
        return scene or None

    def has_unsaved_changes(self):
        return bool(cmds.file(query=True, modified=True))

    def open_file(self, path):
        # actions.open_task already refused a modified scene, so force only skips Maya's prompt.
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
    for status in _active["statuses"]:
        label = status.get("label") or status.get("key") or ""
        cmds.menuItem(parent=menu, label=str(label))


def _show_active():
    """Resolve the task the actions use, show it, load its statuses, and enable the actions."""
    try:
        result = actions.active_task(_client(), _selection)
    except Exception as exc:
        result = {"task": None, "message": str(exc), "statuses": [], "field": None}
    _active["task"] = result.get("task")
    _active["field"] = result.get("field")
    _active["statuses"] = [s for s in result.get("statuses") or [] if isinstance(s, dict) and s.get("key")]
    cmds.text(_ui["active"], edit=True, label=str(result.get("message") or ""))
    _rebuild_statuses()
    enabled = _active["task"] is not None
    for name in _ACTION_BUTTONS:
        cmds.control(_ui[name], edit=True, enable=enabled)
    if result.get("status_message"):
        _set_message(result.get("status_message"))


def _status_key():
    if not _active["statuses"] or "status" not in _ui:
        return None
    if not cmds.optionMenu(_ui["status"], query=True, numberOfItems=True):
        return None
    index = cmds.optionMenu(_ui["status"], query=True, select=True)
    if index < 1 or index > len(_active["statuses"]):
        return None
    return _active["statuses"][index - 1].get("key")


def _load_tasks():
    try:
        result = actions.list_tasks(_client())
    except Exception as exc:
        _set_message(str(exc))
        return
    _fill_tasks(result.get("tasks") or [])
    _set_message(result.get("message"))
    _show_active()


def _on_refresh(*_args):
    _load_tasks()


def _on_use(*_args):
    if not _tasks:
        # Nothing listed yet (the agent was not reachable): load instead.
        _load_tasks()
        return
    task = _selected_task()
    if not task or not task.get("type") or task.get("id") is None:
        _set_message(text("task.pick_row"))
        return
    result = _call(lambda: actions.use_task(_client(), _selection, task["type"], task["id"]))
    if result and result.get("ok"):
        _show_active()


def _on_open(*_args):
    _call(lambda: actions.open_task(_client(), _host(), _selection))


def _on_save_version(*_args):
    _call(lambda: actions.save_version(_client(), _host(), _selection))


def _on_publish(*_args):
    description = cmds.textField(_ui["description"], query=True, text=True).strip()
    _call(lambda: actions.publish(_client(), _host(), _selection, description or None))


def _on_hand_in(*_args):
    result = _call(lambda: actions.hand_in(_client(), _selection, _active["field"], _status_key()))
    if result and result.get("ok"):
        kept = result.get("message")
        _load_tasks()
        _set_message(kept)


def _maya_locale():
    """Maya's interface language ("ru_RU"), else the system's (ADR-0121)."""
    try:
        return cmds.about(uiLanguage=True) or strings.system_locale()
    except Exception:
        return strings.system_locale()


def _build():
    # The account's language, else Maya's; the window is built in it (close and reopen it to switch).
    actions.choose_language(_client(), _maya_locale())
    cmds.window(_WINDOW, title=text("panel.title"), widthHeight=(420, 520))
    cmds.columnLayout(adjustableColumn=True, columnOffset=("both", 8), rowSpacing=6)
    _ui["active"] = cmds.text(label="", align="left", font="boldLabelFont")
    cmds.text(label=text("panel.tasks"), align="left")
    _ui["tasks"] = cmds.textScrollList(numberOfRows=10, allowMultiSelection=False)
    cmds.button(label=text("button.refresh"), annotation=text("tip.refresh"), command=_on_refresh)
    cmds.button(label=text("button.use"), annotation=text("tip.use"), command=_on_use)
    _ui["open"] = cmds.button(label=text("button.open"), annotation=text("tip.open"), command=_on_open)
    _ui["save_version"] = cmds.button(label=text("button.save_version"), annotation=text("tip.save_version"), command=_on_save_version)
    _ui["description"] = cmds.textField(placeholderText=text("label.description"), annotation=text("label.description"))
    _ui["publish"] = cmds.button(label=text("button.publish"), annotation=text("tip.publish"), command=_on_publish)
    _ui["status"] = cmds.optionMenu(label=text("label.status"))
    _ui["hand_in"] = cmds.button(label=text("button.hand_in"), annotation=text("tip.hand_in"), command=_on_hand_in)
    _ui["message"] = cmds.scrollField(editable=False, wordWrap=True, height=64, text="")
    cmds.showWindow(_WINDOW)


def show(*_args):
    """Open the Coreline window and list tasks."""
    if cmds.window(_WINDOW, exists=True):
        cmds.showWindow(_WINDOW)
    else:
        _build()
    _load_tasks()


def startup():
    """Maya startup (userSetup.py, once the UI exists): the shelf button, and this Maya in Deck's connected programs.

    Batch Maya (mayapy, renders) has no UI and does not report itself.
    """
    install_shelf()
    try:
        if cmds.about(batch=True):
            return
    except RuntimeError:
        return
    presence.connect("maya", lambda: cmds.about(version=True))


def install_shelf():
    """Add one shelf button that opens the panel. Safe to call on every startup, after the UI exists."""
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
                if label == "Coreline":
                    return
        cmds.shelfButton(
            parent=_SHELF,
            label="Coreline",
            annotation=text("tip.shelf"),
            command="import coreline; coreline.show()",
            sourceType="python",
        )
    except RuntimeError:
        return
