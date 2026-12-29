"""Coreline for Blender: task list, work files, publish, and hand-in.

The panel calls the shared actions in `coreline_common`, a copy of
integrations/common/coreline_common that ships inside this add-on
(`npm run sync:integrations`), so the add-on works after Blender copies it
into its add-ons folder. File open/save stays here. The background /events
listener refreshes the task list and the active task.

Language (ADR-0121): the Coreline account's, read from the agent on every
task-list refresh, else Blender's interface language. Labels and tooltips are
drawn at runtime in that language with `translate=False`, so Blender's own
dictionary never re-translates them. Only operator names in Blender's search
menu are fixed when the add-on loads, in Blender's language.
"""

bl_info = {
    "name": "Coreline",
    "author": "Coreline",
    "version": (0, 4, 0),
    "blender": (3, 6, 0),
    "location": "3D Viewport > Sidebar > Coreline",
    "description": "Pick a task, open its work file, save a version, publish, and hand it in",
    "category": "Pipeline",
}

import threading

import bpy

from .coreline_common import actions, presence, strings
from .coreline_common.client import AgentClient
from .coreline_common.host import LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE
from .coreline_common.strings import text


def _blender_locale():
    """Blender's interface language ("ru_RU"), else the system's. Read once, on the main thread."""
    try:
        code = bpy.app.translations.locale
    except AttributeError:
        code = None
    return code if isinstance(code, str) and code else strings.system_locale()


_HOST_LOCALE = _blender_locale()
# Until the agent answers: Blender's language. Class attributes below are read in it.
strings.set_language(strings.resolve(None, _HOST_LOCALE))

# One task choice for this add-on session. Actions fill it (env, then GET /context) until Use.
# Each change is reported to the agent, for Coreline Deck's list of connected programs (ADR-0047).
_selection = actions.Selection(on_change=presence.task_changed)
# The listener thread and the operators both resolve _selection.
_selection_lock = threading.Lock()
# Bumped by Use under _selection_lock. An active-task result computed for an
# older selection is dropped instead of overwriting the one Use just showed.
_selection_generation = 0

_lock = threading.Lock()
_pull_lock = threading.Lock()
_stop = threading.Event()
_generation = 0
_apply_scheduled = False
# Not a status key. Shown only when the active task has no statuses.
_NO_STATUS = "__coreline_no_status__"
_enum_items = [(_NO_STATUS, text("status.none"), "")]
# The task Open, Save version, Publish, and Hand in act on, with its status field and choices.
_active = {"task": None, "message": text("task.none"), "field": None, "items": [], "status_message": ""}
_pending = {
    "tasks": [],
    "active": None,
    "active_generation": 0,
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


def _pref(name, default):
    prefs = _preferences()
    value = getattr(prefs, name, None) if prefs else None
    return value if value else default


class BlenderHost:
    """Open and save the current .blend. Template values are the add-on preferences."""

    @property
    def app_key(self):
        return _pref("app_key", "blender")

    @property
    def ext(self):
        return _pref("ext", "blend")

    @property
    def work_template(self):
        return _pref("work_template", WORK_TEMPLATE)

    @property
    def publish_template(self):
        return _pref("publish_template", PUBLISH_TEMPLATE)

    @property
    def link_types(self):
        value = _pref("link_types", ",".join(LINK_TYPES))
        return tuple(part.strip() for part in value.split(",") if part.strip())

    @property
    def default_link(self):
        return _pref("default_link", LINK_TYPES[0])

    def current_path(self):
        path = bpy.data.filepath
        return path if path else None

    def has_unsaved_changes(self):
        return bool(bpy.data.is_dirty)

    def open_file(self, path):
        bpy.ops.wm.open_mainfile(filepath=path)

    def save(self):
        # save_mainfile needs a path. An unsaved scene stays empty so publish can say so.
        if not bpy.data.filepath:
            return
        bpy.ops.wm.save_mainfile()

    def save_as(self, path):
        # check_existing would open a dialog and return before the file exists.
        # actions.save_version already refused an existing path.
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
    index = wm.coreline_task_index
    tasks = wm.coreline_tasks
    if index < 0 or index >= len(tasks):
        return None
    return tasks[index]


def _status_items(self, context):
    global _enum_items
    items = [(key, label, "") for key, label in _active["items"]]
    _enum_items = items or [(_NO_STATUS, text("status.none"), "")]
    return _enum_items


def _apply_active(result):
    """Main thread. Store what actions.active_task returned and keep the status dropdown valid."""
    items = []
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
    _active["task"] = result.get("task")
    _active["message"] = str(result.get("message") or "")
    _active["field"] = result.get("field")
    _active["items"] = items
    _active["status_message"] = str(result.get("status_message") or "")
    _sync_status_value()


def _sync_status_value():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None or not hasattr(wm, "coreline_status"):
        return
    keys = [key for key, _label in _active["items"]]
    try:
        current = wm.coreline_status
    except (TypeError, ValueError):
        current = _NO_STATUS
    if current in keys:
        return
    wm.coreline_status = keys[0] if keys else _NO_STATUS


def _resolve_active():
    """(selection generation, actions.active_task result) for the current selection."""
    with _selection_lock:
        return _selection_generation, actions.active_task(_agent(), _selection)


def _fill_tasks(wm, tasks):
    previous = None
    current = _selected_item(wm)
    if current is not None:
        previous = (current.entity_type, current.record_id)
    wm.coreline_tasks.clear()
    restore = 0
    for index, task in enumerate(tasks):
        item = wm.coreline_tasks.add()
        item.entity_type = "" if task.get("type") is None else str(task.get("type"))
        record_id = task.get("id")
        item.record_id = record_id if isinstance(record_id, int) and not isinstance(record_id, bool) else 0
        item.task_name = "" if task.get("name") is None else str(task.get("name"))
        item.status = "" if task.get("status") is None else str(task.get("status"))
        item.due = "" if task.get("due") is None else str(task.get("due"))
        if previous == (item.entity_type, item.record_id):
            restore = index
    if len(wm.coreline_tasks):
        wm.coreline_task_index = min(restore, len(wm.coreline_tasks) - 1)


def _apply_pending():
    wm = getattr(bpy.context, "window_manager", None)
    if wm is None or not hasattr(wm, "coreline_tasks"):
        return False
    with _lock:
        tasks = list(_pending["tasks"])
        active = _pending["active"]
        generation = _pending["active_generation"]
        _pending["active"] = None
    _fill_tasks(wm, tasks)
    if active is not None and generation == _selection_generation:
        _apply_active(active)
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
        client = _agent()
        # The account's language may have changed since the last refresh; the redraw below shows it.
        actions.choose_language(client, _HOST_LOCALE)
        result = actions.list_tasks(client)
        generation, active = _resolve_active()
    with _lock:
        _pending["tasks"] = list(result.get("tasks") or [])
        _pending["active"] = active
        _pending["active_generation"] = generation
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
    message = str(result.get("message") or "")
    _remember(ok, message)
    if message:
        op.report({"INFO"} if ok else {"ERROR"}, message)
    _redraw()
    return {"FINISHED"} if ok else {"CANCELLED"}


def _has_active_task():
    return _active["task"] is not None


class CORELINE_Preferences(bpy.types.AddonPreferences):
    bl_idname = __name__

    app_key: bpy.props.StringProperty(name=text("pref.app_key"), default="blender")
    ext: bpy.props.StringProperty(name=text("pref.ext"), default="blend")
    work_template: bpy.props.StringProperty(name=text("pref.work_template"), default=WORK_TEMPLATE)
    publish_template: bpy.props.StringProperty(name=text("pref.publish_template"), default=PUBLISH_TEMPLATE)
    link_types: bpy.props.StringProperty(name=text("pref.link_types"), default=",".join(LINK_TYPES))
    default_link: bpy.props.StringProperty(name=text("pref.default_link"), default=LINK_TYPES[0])

    def draw(self, context):
        labels = (
            ("app_key", text("pref.app_key")),
            ("ext", text("pref.ext")),
            ("work_template", text("pref.work_template")),
            ("publish_template", text("pref.publish_template")),
            ("link_types", text("pref.link_types")),
            ("default_link", text("pref.default_link")),
        )
        for prop, label in labels:
            self.layout.prop(self, prop, text=label, translate=False)


class CORELINE_PG_task(bpy.types.PropertyGroup):
    entity_type: bpy.props.StringProperty()
    record_id: bpy.props.IntProperty()
    task_name: bpy.props.StringProperty()
    status: bpy.props.StringProperty()
    due: bpy.props.StringProperty()


class CORELINE_UL_tasks(bpy.types.UIList):
    bl_idname = "CORELINE_UL_tasks"

    def draw_item(self, context, layout, data, item, icon, active_data, active_propname, index):
        row = layout.row(align=True)
        row.label(text=_text(item.task_name), translate=False)
        row.label(text=_text(item.status), translate=False)
        row.label(text=_text(item.due), translate=False)


class CORELINE_OT_use(bpy.types.Operator):
    bl_idname = "coreline.use_task"
    bl_label = text("button.use")
    bl_description = text("tip.use")

    @classmethod
    def description(cls, context, properties):
        return text("tip.use")

    def execute(self, context):
        global _selection_generation
        item = _selected_item(context.window_manager)
        if item is None or not item.entity_type or not item.record_id:
            message = text("task.pick_row")
            self.report({"ERROR"}, message)
            _remember(False, message)
            return {"CANCELLED"}
        with _selection_lock:
            outcome = _run(self, lambda: actions.use_task(_agent(), _selection, item.entity_type, item.record_id))
            if outcome == {"FINISHED"}:
                _selection_generation += 1
        if outcome == {"FINISHED"}:
            generation, active = _resolve_active()
            if generation == _selection_generation:
                _apply_active(active)
            _redraw()
        return outcome


class CORELINE_OT_open(bpy.types.Operator):
    bl_idname = "coreline.open_task"
    bl_label = text("button.open")
    bl_description = text("tip.open")

    @classmethod
    def description(cls, context, properties):
        return text("tip.open")

    @classmethod
    def poll(cls, context):
        return _has_active_task()

    def execute(self, context):
        return _run(self, lambda: actions.open_task(_agent(), _host, _selection))


class CORELINE_OT_save_version(bpy.types.Operator):
    bl_idname = "coreline.save_version"
    bl_label = text("button.save_version")
    bl_description = text("tip.save_version")

    @classmethod
    def description(cls, context, properties):
        return text("tip.save_version")

    @classmethod
    def poll(cls, context):
        return _has_active_task()

    def execute(self, context):
        return _run(self, lambda: actions.save_version(_agent(), _host, _selection))


class CORELINE_OT_publish(bpy.types.Operator):
    bl_idname = "coreline.publish"
    bl_label = text("button.publish")
    bl_description = text("tip.publish")

    @classmethod
    def description(cls, context, properties):
        return text("tip.publish")

    # Not "description": that name is the tooltip callback above.
    note: bpy.props.StringProperty(name=text("label.description"), default="")

    @classmethod
    def poll(cls, context):
        return _has_active_task()

    def invoke(self, context, event):
        self.note = ""
        return context.window_manager.invoke_props_dialog(self)

    def draw(self, context):
        self.layout.prop(self, "note", text=text("label.description"), translate=False)

    def execute(self, context):
        note = self.note.strip() or None
        return _run(self, lambda: actions.publish(_agent(), _host, _selection, note))


class CORELINE_OT_hand_in(bpy.types.Operator):
    bl_idname = "coreline.hand_in"
    bl_label = text("button.hand_in")
    bl_description = text("tip.hand_in")

    @classmethod
    def description(cls, context, properties):
        return text("tip.hand_in")

    @classmethod
    def poll(cls, context):
        return _has_active_task()

    def execute(self, context):
        picked = context.window_manager.coreline_status
        allowed = {key for key, _label in _active["items"]}
        status = picked if picked in allowed else ""
        return _run(self, lambda: actions.hand_in(_agent(), _selection, _active["field"], status))


class CORELINE_PT_tasks(bpy.types.Panel):
    bl_label = text("panel.title")
    bl_idname = "CORELINE_PT_tasks"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Coreline"

    def draw(self, context):
        layout = self.layout
        wm = context.window_manager
        state = _ui_state()
        if state["connection_error"]:
            layout.label(text=state["connection_error"], icon="ERROR", translate=False)
        if not state["list_ok"] and state["list_message"]:
            layout.label(text=state["list_message"], icon="ERROR", translate=False)
        layout.label(text=_active["message"], icon="CHECKMARK" if _has_active_task() else "INFO", translate=False)
        header = layout.row(align=True)
        header.label(text=text("column.name"), translate=False)
        header.label(text=text("column.status"), translate=False)
        header.label(text=text("column.due"), translate=False)
        layout.template_list(
            "CORELINE_UL_tasks",
            "tasks",
            wm,
            "coreline_tasks",
            wm,
            "coreline_task_index",
            rows=6,
        )
        layout.operator(CORELINE_OT_use.bl_idname, text=text("button.use"), translate=False)
        layout.operator(CORELINE_OT_open.bl_idname, text=text("button.open"), translate=False)
        layout.operator(CORELINE_OT_save_version.bl_idname, text=text("button.save_version"), translate=False)
        layout.operator(CORELINE_OT_publish.bl_idname, text=text("button.publish"), translate=False)
        row = layout.row()
        row.enabled = _has_active_task()
        row.prop(wm, "coreline_status", text=text("label.status"), translate=False)
        layout.operator(CORELINE_OT_hand_in.bl_idname, text=text("button.hand_in"), translate=False)
        if _active["status_message"]:
            layout.label(text=_active["status_message"], icon="ERROR", translate=False)
        if state["action_message"]:
            icon = "INFO" if state["action_ok"] else "ERROR"
            layout.label(text=state["action_message"], icon=icon, translate=False)


_classes = (
    CORELINE_Preferences,
    CORELINE_PG_task,
    CORELINE_UL_tasks,
    CORELINE_OT_use,
    CORELINE_OT_open,
    CORELINE_OT_save_version,
    CORELINE_OT_publish,
    CORELINE_OT_hand_in,
    CORELINE_PT_tasks,
)


def _start_listener():
    global _generation
    _generation += 1
    generation = _generation
    _stop.clear()
    thread = threading.Thread(target=_listen, args=(generation,), name="coreline-events", daemon=True)
    thread.start()
    return thread


def register():
    for cls in _classes:
        bpy.utils.register_class(cls)
    bpy.types.WindowManager.coreline_tasks = bpy.props.CollectionProperty(type=CORELINE_PG_task)
    bpy.types.WindowManager.coreline_task_index = bpy.props.IntProperty(name=text("panel.tasks"), default=0)
    bpy.types.WindowManager.coreline_status = bpy.props.EnumProperty(name=text("label.status"), items=_status_items)
    # Background Blender (renders, scripts with -b) is not a program the artist works in.
    if not getattr(bpy.app, "background", False):
        presence.connect("blender", lambda: bpy.app.version_string)
    _start_listener()


def unregister():
    global _generation
    _generation += 1
    _stop.set()
    presence.disconnect()
    wm_type = bpy.types.WindowManager
    for name in ("coreline_tasks", "coreline_task_index", "coreline_status"):
        if hasattr(wm_type, name):
            delattr(wm_type, name)
    for cls in reversed(_classes):
        bpy.utils.unregister_class(cls)
