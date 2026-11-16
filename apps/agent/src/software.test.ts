import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareVersions, pickInstall, scanSoftware, versionAllowed } from "./software.ts";

async function tree(files: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sw-"));
  for (const f of files) {
    await mkdir(dirname(join(root, f)), { recursive: true });
    await writeFile(join(root, f), "");
  }
  return root;
}

test("versions order numerically and match allowed prefixes", () => {
  assert.ok(compareVersions("4.10", "4.9") > 0);
  assert.ok(compareVersions("15.0v2", "15.0v1") > 0);
  assert.ok(compareVersions("4.2", null) > 0);
  assert.equal(versionAllowed("4.2.3", ["4.2"]), true);
  assert.equal(versionAllowed("4.20.1", ["4.2"]), false);
  assert.equal(versionAllowed("15.0v4", ["15.0"]), true);
  assert.equal(versionAllowed(null, ["4.2"]), false);
  assert.equal(versionAllowed(null, []), true);
});

test("finds Linux installs from the catalog with their versions, newest first", async () => {
  const fsRoot = await tree([
    "opt/blender-4.1.1-linux-x64/blender",
    "opt/blender-4.2.3-linux-x64/blender",
    "opt/blender-4.2.3-linux-x64/readme.txt",
    "usr/autodesk/maya2025/bin/maya",
    "opt/hfs20.5.332/bin/houdini",
    "usr/local/Nuke15.0v4/Nuke15.0",
    "usr/bin/krita",
    "home/ann/blender-4.3.0-linux-x64/blender",
  ]);
  const found = await scanSoftware({ os: "linux", fsRoot, home: "/home/ann" });
  const brief = found.map((i) => `${i.key} ${i.version}`);
  assert.deepEqual(brief, ["blender 4.3.0", "blender 4.2.3", "blender 4.1.1", "houdini 20.5.332", "krita null", "maya 2025", "nuke 15.0v4"]);
  // The scan for Linux builds paths with "/"; compare without the host separator, which is a backslash on Windows.
  assert.equal(found[0]!.path.replaceAll("\\", "/"), join(fsRoot, "home/ann/blender-4.3.0-linux-x64/blender").replaceAll("\\", "/"));
  // The project allows 4.2 only: 4.3 is installed but not started.
  assert.equal(pickInstall(found, "blender", { versions: ["4.2"] })!.version, "4.2.3");
  assert.equal(pickInstall(found, "blender", { versions: ["4.2"] }, "4.3.0"), null);
  assert.equal(pickInstall(found, "blender", undefined)!.version, "4.3.0");
  assert.equal(pickInstall(found, "maya", { versions: ["2024"] }), null);
});

test("finds Windows and macOS installs, and studio locations from the project", async () => {
  const win = await tree([
    "Program Files/Blender Foundation/Blender 4.2/blender.exe",
    "Program Files/Autodesk/Maya2024/bin/maya.exe",
    "Program Files/Epic Games/UE_5.4/Engine/Binaries/Win64/UnrealEditor.exe",
    "Program Files/Adobe/Adobe Premiere Pro 2025/Adobe Premiere Pro.exe",
    "Program Files/Adobe/Adobe Substance 3D Designer 15.0.1/Adobe Substance 3D Designer.exe",
    "Studio/tools/comper-2.1/comper.exe",
  ]);
  const found = await scanSoftware({
    os: "windows",
    fsRoot: win,
    programFiles: "C:\\Program Files",
    extra: { comper: { label: "Comper", paths: { windows: ["S:\\Studio\\tools\\comper-*\\comper.exe"] } } },
  });
  assert.deepEqual(found.map((i) => `${i.key} ${i.version}`), ["blender 4.2", "comper 2.1", "maya 2024", "premiere 2025", "substance_designer 15.0.1", "unreal 5.4"]);
  assert.equal(found.find((i) => i.key === "comper")!.label, "Comper");

  const mac = await tree(["Applications/Blender.app/Contents/MacOS/Blender", "Applications/Nuke15.1v1/Nuke15.1v1.app/Contents/MacOS/Nuke15.1"]);
  assert.deepEqual((await scanSoftware({ os: "mac", fsRoot: mac })).map((i) => `${i.key} ${i.version}`), ["blender null", "nuke 15.1v1"]);
});
