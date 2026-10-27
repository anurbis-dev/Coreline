"""Cuetrack for Blender: shows the current task from the desktop agent and follows its changes live."""

bl_info = {
    "name": "Cuetrack",
    "author": "Cuetrack",
    "version": (0, 1, 0),
    "blender": (3, 6, 0),
    "location": "3D Viewport > Sidebar > Cuetrack",
    "description": "Task context from the Cuetrack desktop agent, updated in real time",
    "category": "Pipeline",
}

import threading
import time

import bpy

from .client import AgentClient, AgentError, changed_record, current_task

# Shared between the listener thread and the UI; the UI reads it on redraw.
_state = {"record": None, "error": None, "connected": False}
_lock = threading.Lock()
_stop = threading.Event()
_thread = None

# Field keys shown first; any other visible fields follow.
_PRIMARY = ("name", "code", "status", "entity", "due", "assignees")


def _load():
    task = current_task()
    if not task:
        with _lock:
            _state.update(record=None, error="Blender was not started from Cuetrack (no task in the environment)")
        return
    try:
        rec = AgentClient().record(*task)
        with _lock:
            _state.update(record=rec, error=None)
    except AgentError as e:
        with _lock:
            _state.update(error=str(e))


def _listen():
    """Follows the agent's event stream; reconnects after errors."""
    task = current_task()
    while not _stop.is_set():
        try:
            for event, data in AgentClient().events(timeout=60):
                if _stop.is_set():
                    return
                with _lock:
                    _state["connected"] = True
                if event == "change" and task:
                    rec = changed_record(data, *task)
                    if rec:
                        with _lock:
                            _state.update(record=rec, error=None)
                        _request_redraw()
        except Exception as e:  # network errors, agent restarts
            with _lock:
                _state.update(connected=False, error=str(e))
            _request_redraw()
            _stop.wait(3)


def _request_redraw():
    # UI changes must happen on Blender's main thread.
    def redraw():
        for window in bpy.context.window_manager.windows:
            for area in window.screen.areas:
                if area.type == "VIEW_3D":
                    area.tag_redraw()
        return None

    bpy.app.timers.register(redraw, first_interval=0)


def _format(value):
    if value is None:
        return "-"
    if isinstance(value, dict) and "type" in value and "id" in value:
        return "%s %s" % (value["type"], value["id"])
    if isinstance(value, list):
        return ", ".join(_format(v) for v in value) or "-"
    return str(value)


class CUETRACK_OT_refresh(bpy.types.Operator):
    bl_idname = "cuetrack.refresh"
    bl_label = "Refresh"
    bl_description = "Read the task again from the Cuetrack agent"

    def execute(self, context):
        _load()
        return {"FINISHED"}


class CUETRACK_PT_task(bpy.types.Panel):
    bl_label = "Cuetrack Task"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Cuetrack"

    def draw(self, context):
        layout = self.layout
        with _lock:
            rec, error = _state["record"], _state["error"]
        if error:
            layout.label(text=error, icon="ERROR")
        if rec:
            fields = rec.get("fields", {})
            keys = [k for k in _PRIMARY if k in fields] + sorted(k for k in fields if k not in _PRIMARY and k not in ("id", "created_at", "updated_at"))
            col = layout.column(align=True)
            for key in keys:
                row = col.row()
                row.label(text=key.replace("_", " ").capitalize())
                row.label(text=_format(fields[key]))
        layout.operator(CUETRACK_OT_refresh.bl_idname, icon="FILE_REFRESH")


_classes = (CUETRACK_OT_refresh, CUETRACK_PT_task)


def register():
    global _thread
    for cls in _classes:
        bpy.utils.register_class(cls)
    _load()
    _stop.clear()
    _thread = threading.Thread(target=_listen, name="cuetrack-events", daemon=True)
    _thread.start()


def unregister():
    _stop.set()
    for cls in reversed(_classes):
        bpy.utils.unregister_class(cls)
