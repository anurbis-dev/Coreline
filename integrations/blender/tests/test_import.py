"""The Blender add-on works from a copied folder, the way Blender installs it. No Blender required.

Blender's Install copies the `coreline` folder into its add-ons directory, so
the add-on must not reach outside itself. It carries `coreline_common`, a copy
of integrations/common/coreline_common kept in sync by `npm run sync:integrations`.
"""

import filecmp
import importlib
import os
import shutil
import sys
import tempfile
import types
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_ADDON = os.path.normpath(os.path.join(_HERE, "..", "coreline"))
_COMMON = os.path.normpath(os.path.join(_HERE, "..", "..", "common"))
_SHARED = os.path.join(_COMMON, "coreline_common")
_GENERIC = ("client", "actions", "host", "strings", "coreline_common")


def _stub_bpy(is_dirty=False, locale=None):
    """Just enough of bpy for the add-on module to import and its host to run."""
    bpy = types.ModuleType("bpy")

    def prop(**kwargs):
        return kwargs

    bpy.types = types.SimpleNamespace(
        AddonPreferences=type("AddonPreferences", (), {}),
        PropertyGroup=type("PropertyGroup", (), {}),
        UIList=type("UIList", (), {}),
        Operator=type("Operator", (), {}),
        Panel=type("Panel", (), {}),
        WindowManager=type("WindowManager", (), {}),
    )
    bpy.props = types.SimpleNamespace(
        StringProperty=prop,
        IntProperty=prop,
        EnumProperty=prop,
        CollectionProperty=prop,
    )
    bpy.data = types.SimpleNamespace(filepath="", is_dirty=is_dirty)
    bpy.context = types.SimpleNamespace(preferences=types.SimpleNamespace(addons={}), window_manager=None)
    bpy.app = types.SimpleNamespace(timers=types.SimpleNamespace(register=lambda *args, **kwargs: None))
    if locale is not None:
        bpy.app.translations = types.SimpleNamespace(locale=locale)
    bpy.utils = types.SimpleNamespace(register_class=lambda cls: None, unregister_class=lambda cls: None)
    bpy.ops = types.SimpleNamespace(wm=types.SimpleNamespace())
    return bpy


class CopiedAddonTest(unittest.TestCase):
    def setUp(self):
        self._path = list(sys.path)
        self._modules = set(sys.modules)
        self._saved_bpy = sys.modules.get("bpy")
        self.addons = tempfile.mkdtemp(prefix="blender-addons-")
        shutil.copytree(_ADDON, os.path.join(self.addons, "coreline"), ignore=shutil.ignore_patterns("__pycache__"))
        # Only the add-ons folder: nothing from the repository is importable.
        sys.path[:] = [self.addons] + [p for p in sys.path if os.path.normpath(p) not in (_COMMON, _ADDON)]
        sys.modules["bpy"] = _stub_bpy(is_dirty=True)

    def tearDown(self):
        sys.path[:] = self._path
        for name in set(sys.modules) - self._modules:
            del sys.modules[name]
        if self._saved_bpy is None:
            sys.modules.pop("bpy", None)
        else:
            sys.modules["bpy"] = self._saved_bpy
        shutil.rmtree(self.addons, ignore_errors=True)

    def test_imports_from_the_copied_folder_only(self):
        addon = importlib.import_module("coreline")
        root = os.path.join(self.addons, "coreline")
        self.assertEqual(addon.actions.__name__, "coreline.coreline_common.actions")
        self.assertTrue(os.path.abspath(addon.actions.__file__).startswith(root))
        self.assertTrue(os.path.abspath(sys.modules[addon.AgentClient.__module__].__file__).startswith(root))
        # One client: the error class actions catch is the one the client raises.
        self.assertIs(addon.actions.AgentError, sys.modules["coreline.coreline_common.client"].AgentError)
        # Nothing generic lands at the top level, and sys.path is left alone.
        for name in _GENERIC:
            self.assertNotIn(name, sys.modules)
        self.assertEqual(sys.path[0], self.addons)
        self.assertNotIn(_COMMON, [os.path.normpath(p) for p in sys.path])

    def test_host_defaults_and_dirty_state(self):
        addon = importlib.import_module("coreline")
        host = addon.BlenderHost()
        self.assertEqual((host.app_key, host.ext), ("blender", "blend"))
        self.assertEqual((host.work_template, host.publish_template), ("{link}_work", "{link}_publish"))
        self.assertEqual(host.link_types, ("shot", "asset"))
        self.assertEqual(host.default_link, "shot")
        self.assertTrue(host.has_unsaved_changes())
        self.assertIsNone(host.current_path())
        asset_task = {"type": "task", "id": 1, "fields": {"entity": {"type": "asset", "id": 2}}}
        self.assertEqual(addon.actions.templates_for(host, asset_task), ("asset_work", "asset_publish"))

    def test_open_refuses_unsaved_changes_before_any_request(self):
        addon = importlib.import_module("coreline")
        selection = addon.actions.Selection()
        selection.choose("task", 4)

        class NoAgent:
            def __getattr__(self, name):
                raise AssertionError("the agent was called: %s" % name)

        result = addon.actions.open_task(NoAgent(), addon.BlenderHost(), selection)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "open.unsaved")

    def test_operators_wait_for_an_active_task(self):
        addon = importlib.import_module("coreline")
        for cls in (addon.CORELINE_OT_open, addon.CORELINE_OT_save_version, addon.CORELINE_OT_publish, addon.CORELINE_OT_hand_in):
            self.assertFalse(cls.poll(None))
        addon._apply_active({"task": ("task", 4), "message": "Active task: Layout (task 4)", "field": "status", "statuses": [{"key": "ip", "label": "In progress"}]})
        for cls in (addon.CORELINE_OT_open, addon.CORELINE_OT_save_version, addon.CORELINE_OT_publish, addon.CORELINE_OT_hand_in):
            self.assertTrue(cls.poll(None))
        self.assertEqual(addon._active["items"], [("ip", "In progress")])
        self.assertEqual(addon._status_items(None, None), [("ip", "In progress", "")])


    def test_a_listener_result_for_the_old_selection_does_not_undo_use(self):
        addon = importlib.import_module("coreline")

        class Tasks(list):
            def add(self):
                item = types.SimpleNamespace(entity_type="", record_id=0, task_name="", status="", due="")
                self.append(item)
                return item

        wm = types.SimpleNamespace(coreline_tasks=Tasks(), coreline_task_index=0, coreline_status=addon._NO_STATUS, windows=[])
        sys.modules["bpy"].context.window_manager = wm
        listed = [{"type": "task", "id": 2, "name": "Lighting"}]

        def active_task(client, selection):
            return {"task": selection.task, "message": "Active task: %s %d" % selection.task, "field": "status", "statuses": []}

        def use_task(client, selection, entity_type, record_id):
            selection.choose(entity_type, record_id)
            return {"ok": True, "message": "Using"}

        addon.actions.list_tasks = lambda client: {"ok": True, "message": "", "tasks": listed}
        addon.actions.choose_language = lambda client, host_locale: "en"
        addon.actions.active_task = active_task
        addon.actions.use_task = use_task
        addon._selection.choose("task", 1)

        # The listener resolved task 1 and its result waits for the main thread.
        addon._pull_tasks()
        addon._fill_tasks(wm, listed)
        # Meanwhile the artist presses Use on task 2.
        operator = addon.CORELINE_OT_use()
        operator.report = lambda *args: None
        self.assertEqual(operator.execute(types.SimpleNamespace(window_manager=wm)), {"FINISHED"})
        self.assertEqual(addon._active["task"], ("task", 2))
        # The stale result is dropped.
        addon._apply_pending()
        self.assertEqual(addon._active["task"], ("task", 2))
        # A result computed after Use still applies.
        addon._pull_tasks()
        addon._active["message"] = ""
        addon._apply_pending()
        self.assertEqual(addon._active["message"], "Active task: task 2")

    def test_the_panel_follows_blender_then_the_account_language(self):
        """Headless: what the panel draws, not how Blender renders it (ADR-0121)."""
        sys.modules["bpy"] = _stub_bpy(locale="ru_RU")
        addon = importlib.import_module("coreline")
        strings = sys.modules["coreline.coreline_common.strings"]
        # Before the agent answers: Blender's language, also for the names fixed at load.
        self.assertEqual(strings.language(), "ru")
        self.assertEqual(addon.CORELINE_OT_use.bl_label, "Выбрать")
        self.assertEqual(addon.CORELINE_OT_use.description(None, None), strings.CATALOGS["ru"]["tip.use"])
        self.assertEqual(addon._HOST_LOCALE, "ru_RU")
        # The publish note must not be named "description": that is the tooltip callback.
        self.assertIn("note", addon.CORELINE_OT_publish.__annotations__)
        self.assertTrue(callable(addon.CORELINE_OT_publish.description))

        class Agent:
            answer = {"language": "en"}

            def language(self):
                return self.answer

        agent = Agent()
        asked = []
        addon._agent = lambda: agent
        addon.actions.list_tasks = lambda client: {"ok": True, "message": "", "tasks": []}
        addon.actions.active_task = lambda client, selection: asked.append(strings.language()) or {"task": None, "message": strings.text("task.none")}
        addon._pull_tasks()
        self.assertEqual(strings.language(), "en", "the account wins over Blender")
        self.assertEqual(asked, ["en"])
        self.assertEqual(addon.CORELINE_OT_use.description(None, None), "Use the selected task for Open, Save version, Publish, and Hand in")
        Agent.answer = {"language": None}
        addon._pull_tasks()
        self.assertEqual(strings.language(), "ru", "no account language: Blender's")

        calls = []

        class Layout:
            enabled = True

            def __getattr__(self, name):
                def record(*args, **kwargs):
                    calls.append((name, kwargs))
                    return Layout()

                return record

        wm = types.SimpleNamespace(coreline_tasks=[], coreline_task_index=0)
        addon._active["message"] = strings.text("task.none")
        addon._remember(False, "boom")
        panel = addon.CORELINE_PT_tasks()
        panel.layout = Layout()
        panel.draw(types.SimpleNamespace(window_manager=wm))
        drawn = [(name, kwargs) for name, kwargs in calls if name in ("label", "operator", "prop")]
        self.assertGreater(len(drawn), 8)
        for name, kwargs in drawn:
            self.assertIs(kwargs.get("translate"), False, (name, kwargs))
        texts = [kwargs["text"] for _name, kwargs in drawn]
        for expected in ("Название", "Статус", "Срок", "Выбрать", "Открыть", "Сохранить версию", "Опубликовать", "Сдать", strings.CATALOGS["ru"]["task.none"]):
            self.assertIn(expected, texts)


class BundledCopyTest(unittest.TestCase):
    def test_the_add_on_carries_the_current_shared_package(self):
        copy = os.path.join(_ADDON, "coreline_common")
        names = sorted(n for n in os.listdir(_SHARED) if n.endswith((".py", ".json")))
        copied = sorted(n for n in os.listdir(copy) if n.endswith((".py", ".json")))
        self.assertEqual(copied, names, "run npm run sync:integrations")
        _match, mismatch, errors = filecmp.cmpfiles(_SHARED, copy, names, shallow=False)
        self.assertEqual(mismatch + errors, [], "run npm run sync:integrations")

    def test_the_add_on_does_not_edit_sys_path(self):
        with open(os.path.join(_ADDON, "__init__.py"), encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn("sys.path", source)
        self.assertNotIn('"..", "..", "common"', source)
