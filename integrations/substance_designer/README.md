Install: leave this folder in the repo so cuetrack.py can import integrations/common. Add integrations/substance_designer in Edit > Preferences > Projects > Python, or set SBS_DESIGNER_PYTHON_PATH to that folder, enable Cuetrack in Tools > Plugin Manager, and restart Designer.
The agent must be running.
Six buttons, in order: the task list (Tasks: name, status, due), Use, Open, Save version, Publish (optional description), and Hand in. A status dropdown from the agent sits before Hand in. Action messages show under the buttons. Status keys are not hardcoded.
Open, save, and save-as call SDPackageMgr.loadUserPackage, savePackage, and savePackageAs. The current path is SDPackage.getFilePath on the current graph's package. No sd call was invented to make a just-loaded package the current graph.
Designer is not executed in CI.
