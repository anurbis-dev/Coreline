"""Cuetrack for Blender: task list, work files, publish, and hand-in.

The panel calls integrations/common/actions.py. File open/save stays here.
The background /events listener only refreshes that list.
"""

bl_info = {
    "name": "Cuetrack",
    "author": "Cuetrack",
    "version": (0, 3, 0),
    "blender": (3, 6, 0),
    "location": "3D Viewport > Sidebar > Cuetrack",
    "description": "Pick a task, open its work file, save a version, publish, and hand it in",
    "category": "Pipeline",
}

import os
import sys
import threading

import bpy

# integrations/common, from this file, so opening Blender does not depend on the process cwd.
_COMMON_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
if os.path.isdir(_COMMON_DIR) and _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)

from .client import AgentClient
import actions

# One task choice for this add-on session. Actions fill it (env, then GET /context) until Use.
_selection = actions.Selection()

_lock = threading.Lock()
_pull_lock = threading.Lock()
_stop = threading.Event()
_generation = 0
_apply_scheduled = False
_applying = False
# Not a status key. Shown only when status_choices returned nothing.
_NO_STATUS = "__cuetrack_no_status__"
_enum_items = [(_NO_STATUS, "No status", "")]
_status_state = {"type": None, "items": [], "message": ""}
_pending = {
    "tasks": [],
    "list_ok": True,
    "list_message": "",
    "connection_error": "",
    "action_ok": True,
    "action_message": "",
}


def _agent():
    return AgentClient()


def _preferences():
    addon = bpy.context.preferences.addons.get(__name__)
    return addon.preferences if addon else None


class BlenderHost:
    """Open and save the current .blend. Template values are the add-on preferences."""

    @property
    def app_key(self):
        prefs = _preferences()
        return prefs.app_key if prefs else "blender"

    @property
    def ext(self):
        prefs = _preferences()
        return prefs.ext if prefs else "blend"

    @property
    def work_template(self):
        prefs = _preferences()
        return prefs.work_template if prefs else "shot_work"

    @property
    def publish_template(self):
        prefs = _preferences()
        return prefs.publish_template if prefs else "shot_publish"

    def current_path(self):
        path = bpy.data.filepath
        return path if path else None

    def open_file(self, path):
        bpy.ops.wm.open_mainfile(filepath=path)

    def save(self):
        # save_mainfile needs a path. An unsaved scene stays empty so publish can say so.
        if not bpy.data.filepath:
            return
        bpy.ops.wm.save_mainfile()

    def save_as(self, path):
        # check_existing would open a dialog and return before the file exists.
        bpy.ops.wm.save_as_mainfile(filepath=path, check_existing=False)


_host = BlenderHost()


def _text(value):
    if value is None or value == "":
        return "-"
    return str(value)


def _remember(ok, message):
    with _lock:
        _pending["action_ok"] = bool(ok)
        _pending["action_message"] = message or ""


def _ui_state():
    with _lock:
        return {
            "list_ok": _pending["list_ok"],
            "list_message": _pending["list_message"],
            "connection_error": _pending["connection_error"],
            "action_ok": _pending["action_ok"],
            "action_message": _pending["action_message"],
        }


def _redraw():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None:
        return
    for window in wm.windows:
        screen = window.screen
        if screen is None:
            continue
        for area in screen.areas:
            if area.type == "VIEW_3D":
                area.tag_redraw()


def _request_redraw():
    """Main-thread redraw. A dead event stream must not rebuild the list."""

    def draw():
        if not _stop.is_set():
            _redraw()
        return None

    try:
        bpy.app.timers.register(draw, first_interval=0)
    except Exception:
        return


def _selected_item(wm):
    index = wm.cuetrack_task_index
    tasks = wm.cuetrack_tasks
    if index < 0 or index >= len(tasks):
        return None
    return tasks[index]


def _selected_type(wm):
    item = _selected_item(wm)
    if item is None or not item.entity_type:
        return None
    return item.entity_type


def _status_items(self, context):
    global _enum_items
    items = [(key, label, "") for key, label in _status_state["items"]]
    _enum_items = items or [(_NO_STATUS, "No status", "")]
    return _enum_items


def _load_statuses(entity_type, force=False):
    if not force and _status_state["type"] == entity_type:
        return
    items = []
    message = ""
    if entity_type:
        result = actions.status_choices(_agent(), entity_type)
        if not result.get("ok"):
            message = str(result.get("message") or "")
        seen = set()
        for status in result.get("statuses") or []:
            if not isinstance(status, dict):
                continue
            key = status.get("key")
            if not isinstance(key, str) or key == "" or key in seen:
                continue
            seen.add(key)
            label = status.get("label")
            items.append((key, label if isinstance(label, str) and label else key))
    _status_state["type"] = entity_type
    _status_state["items"] = items
    _status_state["message"] = message
    _sync_status_value()


def _sync_status_value():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None or not hasattr(wm, "cuetrack_status"):
        return
    keys = [key for key, _label in _status_state["items"]]
    try:
        current = wm.cuetrack_status
    except (TypeError, ValueError):
        current = _NO_STATUS
    if current in keys:
        return
    wm.cuetrack_status = keys[0] if keys else _NO_STATUS


def _fill_tasks(wm, tasks):
    global _applying
    previous = None
    current = _selected_item(wm)
    if current is not None:
        previous = (current.entity_type, current.record_id)
    _applying = True
    try:
        wm.cuetrack_tasks.clear()
        restore = 0
        for index, task in enumerate(tasks):
            item = wm.cuetrack_tasks.add()
            item.entity_type = "" if task.get("type") is None else str(task.get("type"))
            record_id = task.get("id")
            item.record_id = record_id if isinstance(record_id, int) and not isinstance(record_id, bool) else 0
            item.task_name = "" if task.get("name") is None else str(task.get("name"))
            item.status = "" if task.get("status") is None else str(task.get("status"))
            item.due = "" if task.get("due") is None else str(task.get("due"))
            if previous == (item.entity_type, item.record_id):
                restore = index
        if len(wm.cuetrack_tasks):
            wm.cuetrack_task_index = min(restore, len(wm.cuetrack_tasks) - 1)
    finally:
        _applying = False
    _load_statuses(_selected_type(wm), force=True)


def _apply_pending():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None or not hasattr(wm, "cuetrack_tasks"):
        return False
    with _lock:
        tasks = list(_pending["tasks"])
    _fill_tasks(wm, tasks)
    _redraw()
    return True


def _request_apply():
    global _apply_scheduled
    with _lock:
        if _apply_scheduled:
            return
        _apply_scheduled = True

    def apply():
        global _apply_scheduled
        if _stop.is_set():
            with _lock:
                _apply_scheduled = False
            return None
        try:
            ready = _apply_pending()
        except Exception as exc:
            _remember(False, str(exc))
            _redraw()
            ready = True
        if not ready:
            return 0.2
        with _lock:
            _apply_scheduled = False
        return None

    try:
        bpy.app.timers.register(apply, first_interval=0)
    except Exception:
        with _lock:
            _apply_scheduled = False


def _pull_tasks():
    with _pull_lock:
        result = actions.list_tasks(_agent())
    with _lock:
        _pending["tasks"] = list(result.get("tasks") or [])
        _pending["list_ok"] = bool(result.get("ok"))
        _pending["list_message"] = "" if result.get("ok") else str(result.get("message") or "")
        if result.get("ok"):
            _pending["connection_error"] = ""
    _request_apply()


def _listen(generation):
    """Follow GET /events. A browser status change arrives as a change event."""
    while not _stop.is_set() and generation == _generation:
        try:
            for event, _data in _agent().events(timeout=60):
                if _stop.is_set() or generation != _generation:
                    return
                if event == "hello" or event == "change":
                    _pull_tasks()
        except Exception as exc:
            if _stop.is_set() or generation != _generation:
                return
            with _lock:
                _pending["connection_error"] = str(exc)
            _request_redraw()
            _stop.wait(3)


def _on_task_index(self, context):
    if _stop.is_set() or _applying:
        return
    _load_statuses(_selected_type(self))


def _run(op, fn):
    try:
        result = fn()
    except Exception as exc:
        message = str(exc)
        _remember(False, message)
        op.report({"ERROR"}, message)
        _redraw()
        return {"CANCELLED"}
    ok = bool(result.get("ok"))
    message = str(result.get("message") or ("Done" if ok else "Failed"))
    _remember(ok, message)
    op.report({"INFO"} if ok else {"ERROR"}, message)
    _redraw()
    return {"FINISHED"} if ok else {"CANCELLED"}


class CUETRACK_Preferences(bpy.types.AddonPreferences):
    bl_idname = __name__

    app_key: bpy.props.StringProperty(name="App key", default="blender")
    ext: bpy.props.StringProperty(name="Extension", default="blend")
    work_template: bpy.props.StringProperty(name="Work file template", default="shot_work")
    publish_template: bpy.props.StringProperty(name="Publish template", default="shot_publish")

    def draw(self, context):
        for prop in ("app_key", "ext", "work_template", "publish_template"):
            self.layout.prop(self, prop)


class CUETRACK_PG_task(bpy.types.PropertyGroup):
    entity_type: bpy.props.StringProperty()
    record_id: bpy.props.IntProperty()
    task_name: bpy.props.StringProperty()
    status: bpy.props.StringProperty()
    due: bpy.props.StringProperty()


class CUETRACK_UL_tasks(bpy.types.UIList):
    bl_idname = "CUETRACK_UL_tasks"

    def draw_item(self, context, layout, data, item, icon, active_data, active_propname, index):
        row = layout.row(align=True)
        row.label(text=_text(item.task_name))
        row.label(text=_text(item.status))
        row.label(text=_text(item.due))


class CUETRACK_OT_use(bpy.types.Operator):
    bl_idname = "cuetrack.use_task"
    bl_label = "Use"
    bl_description = "Use the selected task for Open, Save version, Publish, and Hand in"

    def execute(self, context):
        item = _selected_item(context.window_manager)
        if item is None or not item.entity_type or not item.record_id:
            self.report({"ERROR"}, "No task selected")
            _remember(False, "No task selected")
            return {"CANCELLED"}
        return _run(self, lambda: actions.use_task(_agent(), _selection, item.entity_type, item.record_id))


class CUETRACK_OT_open(bpy.types.Operator):
    bl_idname = "cuetrack.open_task"
    bl_label = "Open"
    bl_description = "Open the newest work file already on disk for the task"

    def execute(self, context):
        return _run(self, lambda: actions.open_task(_agent(), _host, _selection))


class CUETRACK_OT_save_version(bpy.types.Operator):
    bl_idname = "cuetrack.save_version"
    bl_label = "Save version"
    bl_description = "Save this scene as the next work file version"

    def execute(self, context):
        return _run(self, lambda: actions.save_version(_agent(), _host, _selection))


class CUETRACK_OT_publish(bpy.types.Operator):
    bl_idname = "cuetrack.publish"
    bl_label = "Publish"
    bl_description = "Save this file, then publish it"

    description: bpy.props.StringProperty(name="Description", default="")

    def invoke(self, context, event):
        self.description = ""
        return context.window_manager.invoke_props_dialog(self)

    def execute(self, context):
        text = self.description.strip() or None
        return _run(self, lambda: actions.publish(_agent(), _host, _selection, text))


class CUETRACK_OT_hand_in(bpy.types.Operator):
    bl_idname = "cuetrack.hand_in"
    bl_label = "Hand in"
    bl_description = "Set the task status to the key picked in the dropdown"

    def execute(self, context):
        picked = context.window_manager.cuetrack_status
        allowed = {key for key, _label in _status_state["items"]}
        status = picked if picked in allowed else ""
        return _run(self, lambda: actions.hand_in(_agent(), _selection, status))


class CUETRACK_PT_tasks(bpy.types.Panel):
    bl_label = "Cuetrack"
    bl_idname = "CUETRACK_PT_tasks"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Cuetrack"

    def draw(self, context):
        layout = self.layout
        wm = context.window_manager
        state = _ui_state()
        if state["connection_error"]:
            layout.label(text=state["connection_error"], icon="ERROR")
        if not state["list_ok"] and state["list_message"]:
            layout.label(text=state["list_message"], icon="ERROR")
        header = layout.row(align=True)
        header.label(text="Name")
        header.label(text="Status")
        header.label(text="Due")
        layout.template_list(
            "CUETRACK_UL_tasks",
            "tasks",
            wm,
            "cuetrack_tasks",
            wm,
            "cuetrack_task_index",
            rows=6,
        )
        layout.operator(CUETRACK_OT_use.bl_idname, text="Use")
        layout.operator(CUETRACK_OT_open.bl_idname, text="Open")
        layout.operator(CUETRACK_OT_save_version.bl_idname, text="Save version")
        layout.operator(CUETRACK_OT_publish.bl_idname, text="Publish")
        layout.prop(wm, "cuetrack_status", text="Status")
        layout.operator(CUETRACK_OT_hand_in.bl_idname, text="Hand in")
        if _status_state["message"]:
            layout.label(text=_status_state["message"], icon="ERROR")
        if state["action_message"]:
            icon = "INFO" if state["action_ok"] else "ERROR"
            layout.label(text=state["action_message"], icon=icon)


_classes = (
    CUETRACK_Preferences,
    CUETRACK_PG_task,
    CUETRACK_UL_tasks,
    CUETRACK_OT_use,
    CUETRACK_OT_open,
    CUETRACK_OT_save_version,
    CUETRACK_OT_publish,
    CUETRACK_OT_hand_in,
    CUETRACK_PT_tasks,
)


def _start_listener():
    global _generation
    _generation += 1
    generation = _generation
    _stop.clear()
    thread = threading.Thread(target=_listen, args=(generation,), name="cuetrack-events", daemon=True)
    thread.start()
    return thread


def register():
    for cls in _classes:
        bpy.utils.register_class(cls)
    bpy.types.WindowManager.cuetrack_tasks = bpy.props.CollectionProperty(type=CUETRACK_PG_task)
    bpy.types.WindowManager.cuetrack_task_index = bpy.props.IntProperty(name="Task", default=0, update=_on_task_index)
    bpy.types.WindowManager.cuetrack_status = bpy.props.EnumProperty(name="Status", items=_status_items)
    _start_listener()


def unregister():
    global _generation
    _generation += 1
    _stop.set()
    wm_type = bpy.types.WindowManager
    for name in ("cuetrack_tasks", "cuetrack_task_index", "cuetrack_status"):
        if hasattr(wm_type, name):
            delattr(wm_type, name)
    for cls in reversed(_classes):
        bpy.utils.unregister_class(cls)
