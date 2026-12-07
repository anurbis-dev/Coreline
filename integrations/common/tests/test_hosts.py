"""Host glue with stub DCC modules. The DCCs themselves are not run in CI (ADR-0032).

Run: python -m unittest discover -s integrations/common/tests
"""

import importlib.util
import os
import sys
import types
import unittest

_COMMON = os.path.normpath(os.path.join(os.path.dirname(__file__), ".."))
_INTEGRATIONS = os.path.dirname(_COMMON)
sys.path.insert(0, _COMMON)

from coreline_common import actions  # noqa: E402


def _module(name, **attrs):
    mod = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(mod, key, value)
    return mod


def _qt_modules(prefix):
    core = _module(prefix + ".QtCore", Qt=types.SimpleNamespace(UserRole=256))
    widgets = _module(prefix + ".QtWidgets", QWidget=object)
    return core, widgets


class NoAgent:
    """Any agent call fails the test: these checks must happen before a request."""

    def __getattr__(self, name):
        raise AssertionError("the agent was called: %s" % name)


class StubbedImport(unittest.TestCase):
    def setUp(self):
        self._modules = dict(sys.modules)
        self._path = list(sys.path)

    def tearDown(self):
        for name in list(sys.modules):
            if name not in self._modules:
                del sys.modules[name]
        sys.modules.update(self._modules)
        sys.path[:] = self._path

    def load(self, name, relative_path, stubs):
        sys.modules.update(stubs)
        spec = importlib.util.spec_from_file_location(name, os.path.join(_INTEGRATIONS, relative_path))
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        return module

    def selection(self):
        picked = actions.Selection()
        picked.choose("task", 4)
        return picked


class MayaTest(StubbedImport):
    def stubs(self, modified):
        calls = []

        def file(*args, **kwargs):
            calls.append((args, kwargs))
            if kwargs.get("query") and kwargs.get("modified"):
                return modified
            if kwargs.get("query") and kwargs.get("sceneName"):
                return "/p/scene.ma"
            return None

        cmds = _module("maya.cmds", file=file, about=lambda **kwargs: calls.append(("about", kwargs)) or False)
        deferred = []
        utils = _module("maya.utils", executeDeferred=deferred.append)
        maya = _module("maya", cmds=cmds, utils=utils)
        return {"maya": maya, "maya.cmds": cmds, "maya.utils": utils}, calls, deferred

    def test_open_refuses_a_modified_scene_and_forces_only_after_the_check(self):
        stubs, calls, _deferred = self.stubs(modified=True)
        maya = self.load("coreline_maya_test", "maya/coreline/__init__.py", stubs)
        host = maya.MayaHost()
        self.assertTrue(host.has_unsaved_changes())
        result = actions.open_task(NoAgent(), host, self.selection())
        self.assertEqual(result["code"], "open.unsaved")
        self.assertFalse(any(kwargs.get("open") for _args, kwargs in calls if isinstance(kwargs, dict)))
        self.assertEqual(actions.templates_for(host, {"type": "task", "fields": {"entity": {"type": "asset", "id": 1}}}), ("asset_work", "asset_publish"))

    def test_user_setup_defers_the_shelf_until_the_ui_exists(self):
        stubs, calls, deferred = self.stubs(modified=False)
        sys.modules.update(stubs)
        sys.modules.pop("coreline", None)
        self.load("userSetup", "maya/coreline/userSetup.py", {})
        self.assertEqual(deferred, [sys.modules["coreline"].startup])
        self.assertEqual(calls, [], "userSetup must not touch the UI before Maya builds it")

    def test_startup_reports_an_interactive_maya_to_the_agent(self):
        from coreline_common import presence

        connected = []
        original = presence.connect
        presence.connect = lambda program, version=None: connected.append((program, version() if callable(version) else version))
        self.addCleanup(setattr, presence, "connect", original)
        batch = {"value": False}

        def about(**kwargs):
            if kwargs.get("batch"):
                return batch["value"]
            if kwargs.get("version"):
                return "2025"
            return None

        stubs, _calls, _deferred = self.stubs(modified=False)
        stubs["maya.cmds"].about = about
        stubs["maya.cmds"].shelfLayout = lambda *args, **kwargs: False
        maya = self.load("coreline_maya_test", "maya/coreline/__init__.py", stubs)
        maya.startup()
        self.assertEqual(connected, [("maya", "2025")])
        batch["value"] = True
        maya.startup()
        self.assertEqual(len(connected), 1, "batch Maya does not report itself")

    def test_paths_and_shelf_buttons_from_before_the_rename_still_load_coreline(self):
        # ADR-0035: MAYA_SCRIPT_PATH may still name integrations/maya/cuetrack, and old shelf buttons import cuetrack.
        stubs, _calls, deferred = self.stubs(modified=False)
        sys.modules.update(stubs)
        for name in ("coreline", "cuetrack"):
            sys.modules.pop(name, None)
        self.load("userSetup", "maya/cuetrack/userSetup.py", {})
        coreline = sys.modules["coreline"]
        self.assertTrue(coreline.__file__.endswith(os.path.join("maya", "coreline", "__init__.py")))
        self.assertEqual(deferred, [coreline.startup])
        old = self.load("cuetrack", "maya/cuetrack/__init__.py", {})
        self.assertIs(old.show, coreline.show)
        self.assertIs(old.install_shelf, coreline.install_shelf)


class HoudiniTest(StubbedImport):
    def test_dirty_check_and_open_without_a_second_prompt(self):
        loads = []
        hip = types.SimpleNamespace(
            hasUnsavedChanges=lambda: True,
            load=lambda path, **kwargs: loads.append((path, kwargs)),
            isNewFile=lambda: False,
            path=lambda: "/p/a.hip",
            save=lambda **kwargs: None,
        )
        core, widgets = _qt_modules("hutil.Qt")
        qt = _module("hutil.Qt", QtCore=core, QtWidgets=widgets)
        stubs = {"hou": _module("hou", hipFile=hip), "hutil": _module("hutil", Qt=qt), "hutil.Qt": qt}
        houdini = self.load("coreline_houdini_test", "houdini/coreline/__init__.py", stubs)
        host = houdini.HoudiniHost()
        self.assertEqual(actions.open_task(NoAgent(), host, self.selection())["code"], "open.unsaved")
        host.open_file("/p/b.hip")
        self.assertEqual(loads, [("/p/b.hip", {"suppress_save_prompt": True})])


class HoudiniStartupTest(StubbedImport):
    """pythonrc.py at Houdini start registers a graphical session with the agent; hython and hbatch do not."""

    def _startup(self):
        startup = self.load("coreline_startup_test", "houdini/coreline_startup.py", {})
        from coreline_common import presence
        calls = []
        original = presence.connect
        presence.connect = lambda program, version=None: calls.append((program, version() if callable(version) else version))
        self.addCleanup(setattr, presence, "connect", original)
        return startup, calls

    def _hou(self, ui, name):
        return _module("hou", isUIAvailable=lambda: ui, applicationName=lambda: name, applicationVersionString=lambda: "20.5.410")

    def test_a_graphical_houdini_registers_once_the_ui_is_up(self):
        startup, calls = self._startup()
        deferred = []
        sys.modules["hdefereval"] = _module("hdefereval", executeDeferred=deferred.append)
        self.assertTrue(startup.start(self._hou(True, "houdinifx")))
        self.assertEqual(calls, [], "nothing before the main window exists")
        deferred[0]()
        self.assertEqual(calls, [("houdini", "20.5.410")])

    def test_without_hdefereval_it_registers_at_once(self):
        startup, calls = self._startup()
        sys.modules["hdefereval"] = None  # import raises ImportError
        self.assertTrue(startup.start(self._hou(True, "houdini")))
        self.assertEqual(calls, [("houdini", "20.5.410")])

    def test_batch_sessions_do_not_register(self):
        startup, calls = self._startup()
        sys.modules["hdefereval"] = _module("hdefereval", executeDeferred=lambda fn: fn())
        self.assertFalse(startup.start(self._hou(False, "hython")))
        self.assertFalse(startup.start(self._hou(True, "hbatch")))
        broken = _module("hou", isUIAvailable=lambda: (_ for _ in ()).throw(RuntimeError("no ui")))
        self.assertFalse(startup.start(broken))
        self.assertEqual(calls, [])

    def test_every_pythonrc_is_the_same_and_only_calls_start(self):
        root = os.path.join(_INTEGRATIONS, "houdini")
        folders = sorted(d for d in os.listdir(root) if d.startswith("python") and d.endswith("libs"))
        self.assertIn("python3.11libs", folders)
        bodies = set()
        for folder in folders:
            with open(os.path.join(root, folder, "pythonrc.py"), encoding="utf-8") as f:
                bodies.add(f.read())
        self.assertEqual(len(bodies), 1)
        self.assertIn("coreline_startup.start()", bodies.pop())


class PainterTest(StubbedImport):
    def test_dirty_check_and_asset_default(self):
        state = {"open": True, "dirty": True}
        project = _module(
            "substance_painter.project",
            is_open=lambda: state["open"],
            needs_saving=lambda: state["dirty"],
            file_path=lambda: "/p/a.spp",
        )
        ui = _module("substance_painter.ui")
        core, widgets = _qt_modules("PySide6")
        stubs = {
            "substance_painter": _module("substance_painter", project=project, ui=ui),
            "substance_painter.project": project,
            "substance_painter.ui": ui,
            "PySide6": _module("PySide6", QtCore=core, QtWidgets=widgets),
            "PySide6.QtCore": core,
            "PySide6.QtWidgets": widgets,
        }
        painter = self.load("coreline_painter_test", "substance_painter/coreline.py", stubs)
        host = painter.PainterHost()
        self.assertEqual(actions.open_task(NoAgent(), host, self.selection())["code"], "open.unsaved")
        state["dirty"] = False
        self.assertFalse(host.has_unsaved_changes())
        self.assertEqual(actions.templates_for(host, {"type": "task", "fields": {}}), ("asset_work", "asset_publish"))
        self.assertEqual(actions.templates_for(host, {"type": "task", "fields": {"entity": {"type": "shot", "id": 1}}}), ("shot_work", "shot_publish"))

        # ADR-0035: a startup link to substance_painter/cuetrack.py made before the rename loads the same plugin.
        sys.modules.pop("coreline", None)
        old = self.load("cuetrack_painter_test", "substance_painter/cuetrack.py", {})
        coreline = sys.modules["coreline"]
        self.assertTrue(coreline.__file__.endswith(os.path.join("substance_painter", "coreline.py")))
        self.assertIs(old.start_plugin, coreline.start_plugin)
        self.assertIs(old.close_plugin, coreline.close_plugin)


class _Package:
    def __init__(self, path):
        self.path = path

    def getFilePath(self):
        return self.path


class _PackageManager:
    def __init__(self):
        self.packages = []
        self.saved = []

    def loadUserPackage(self, path, updatePackages=True):
        package = _Package(path)
        self.packages.append(package)
        return package

    def getUserPackages(self):
        return list(self.packages)

    def savePackage(self, package):
        self.saved.append(("save", package.path))

    def savePackageAs(self, package, path):
        self.saved.append(("save_as", package.path, path))
        package.path = path


class DesignerTest(StubbedImport):
    def test_save_version_saves_the_package_open_loaded(self):
        designer = self.load("coreline_designer_test", "substance_designer/coreline.py", {})
        manager = _PackageManager()
        focused = manager.loadUserPackage("/p/other.sbs")
        graph = types.SimpleNamespace(getPackage=lambda: focused)
        app = types.SimpleNamespace(
            getPackageMgr=lambda: manager,
            getQtForPythonUIMgr=lambda: types.SimpleNamespace(getCurrentGraph=lambda: graph),
        )
        host = designer.DesignerHost()
        host._application = lambda: app
        self.assertEqual(host.current_path(), "/p/other.sbs")
        self.assertFalse(host.has_unsaved_changes())
        host.open_file("/p/asset_v002.sbs")
        self.assertEqual(host.current_path(), "/p/asset_v002.sbs")
        host.save_as("/p/asset_v003.sbs")
        self.assertEqual(manager.saved, [("save_as", "/p/asset_v002.sbs", "/p/asset_v003.sbs")])
        self.assertEqual(host.current_path(), "/p/asset_v003.sbs")
        host.save()
        self.assertEqual(manager.saved[-1], ("save", "/p/asset_v003.sbs"))
        # The artist closed that package: the current graph's package is the file again.
        manager.packages = [focused]
        self.assertEqual(host.current_path(), "/p/other.sbs")
        self.assertEqual(actions.templates_for(host, {}), ("asset_work", "asset_publish"))
