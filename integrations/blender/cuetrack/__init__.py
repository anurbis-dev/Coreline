"""Cuetrack for Blender: shows the current task from the desktop agent and follows its changes live."""

bl_info = {
    "name": "Cuetrack",
    "author": "Cuetrack",
    "version": (0, 2, 0),
    "blender": (3, 6, 0),
    "location": "3D Viewport > Sidebar > Cuetrack",
    "description": "Task context from the Cuetrack desktop agent, updated in real time; folders, work files, and publishing",
    "category": "Pipeline",
}

import os
import sys
import threading
import time

import bpy

# integrations/common, from this file's location, so opening Blender does not depend on the process cwd.
_common = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "common"))
if os.path.isdir(_common) and _common not in sys.path:
    sys.path.insert(0, _common)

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


class CUETRACK_Preferences(bpy.types.AddonPreferences):
    bl_idname = __name__

    # Template keys from the studio's pipeline configuration (ADR-0016).
    work_template: bpy.props.StringProperty(name="Work file template", default="shot_work")
    publish_template: bpy.props.StringProperty(name="Publish template", default="shot_publish")
    app: bpy.props.StringProperty(name="App key", default="blender")

    def draw(self, context):
        for prop in ("work_template", "publish_template", "app"):
            self.layout.prop(self, prop)


def _prefs(context):
    return context.preferences.addons[__name__].preferences


def _task_or_report(op):
    task = current_task()
    if not task:
        op.report({"ERROR"}, "Blender was not started from Cuetrack (no task in the environment)")
    return task


class CUETRACK_OT_folders(bpy.types.Operator):
    bl_idname = "cuetrack.folders"
    bl_label = "Create Folders"
    bl_description = "Create the task's folders from the studio's folder templates"

    def execute(self, context):
        task = _task_or_report(self)
        if not task:
            return {"CANCELLED"}
        try:
            made = AgentClient().folders(*task)
        except AgentError as e:
            self.report({"ERROR"}, str(e))
            return {"CANCELLED"}
        self.report({"INFO"}, "%d folders ready" % len(made))
        return {"FINISHED"}


class CUETRACK_OT_save_version(bpy.types.Operator):
    bl_idname = "cuetrack.save_version"
    bl_label = "Save New Version"
    bl_description = "Save this scene as the next work file version, named by the studio template"

    def execute(self, context):
        task = _task_or_report(self)
        if not task:
            return {"CANCELLED"}
        prefs = _prefs(context)
        try:
            target = AgentClient().workfile(task[0], task[1], prefs.work_template, {"app": prefs.app, "ext": "blend"})
        except AgentError as e:
            self.report({"ERROR"}, str(e))
            return {"CANCELLED"}
        bpy.ops.wm.save_as_mainfile(filepath=target["path"])
        self.report({"INFO"}, "Saved version %d: %s" % (target["version"], target["path"]))
        return {"FINISHED"}


class CUETRACK_OT_publish(bpy.types.Operator):
    bl_idname = "cuetrack.publish"
    bl_label = "Publish"
    bl_description = "Save, then copy this scene into the next publish version and record it in Cuetrack"

    description: bpy.props.StringProperty(name="Description")

    def invoke(self, context, event):
        return context.window_manager.invoke_props_dialog(self)

    def execute(self, context):
        task = _task_or_report(self)
        if not task:
            return {"CANCELLED"}
        if not bpy.data.filepath:
            self.report({"ERROR"}, "Save the scene first (Save New Version)")
            return {"CANCELLED"}
        bpy.ops.wm.save_mainfile()
        prefs = _prefs(context)
        try:
            result = AgentClient().publish(task[0], task[1], prefs.publish_template, bpy.data.filepath, {"app": prefs.app, "ext": "blend"}, self.description)
        except AgentError as e:
            self.report({"ERROR"}, str(e))
            return {"CANCELLED"}
        self.report({"INFO"}, "Published version %d" % result["plan"]["version"])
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
        col = layout.column(align=True)
        col.operator(CUETRACK_OT_folders.bl_idname, icon="NEWFOLDER")
        col.operator(CUETRACK_OT_save_version.bl_idname, icon="FILE_TICK")
        col.operator(CUETRACK_OT_publish.bl_idname, icon="EXPORT")


_classes = (CUETRACK_Preferences, CUETRACK_OT_refresh, CUETRACK_OT_folders, CUETRACK_OT_save_version, CUETRACK_OT_publish, CUETRACK_PT_task)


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
