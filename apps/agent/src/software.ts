// Installed software detection (ADR-0018): a catalog of where common DCC programs install on each system,
// plus studio-specific locations from the project's pipeline configuration. No registry or package-manager
// queries: a few directory listings, so a scan takes milliseconds and works the same everywhere.

import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { Os, SoftwareDef } from "@coreline/shared";

export interface CatalogEntry {
  label: string;
  icon: string;
  /** Executable locations; "*" matches within one folder or file name. {home} and {programFiles} are filled in. */
  paths: Partial<Record<Os, string[]>>;
  /** Reads the version from the executable's path. */
  version?: RegExp;
}

export const CATALOG: Record<string, CatalogEntry> = {
  blender: {
    label: "Blender",
    icon: "blender",
    paths: {
      windows: ["{programFiles}\\Blender Foundation\\Blender *\\blender.exe"],
      mac: ["/Applications/Blender*.app/Contents/MacOS/Blender"],
      linux: ["/opt/blender*/blender", "{home}/blender*/blender", "{home}/Applications/blender*/blender", "/usr/bin/blender", "/snap/bin/blender"],
    },
    version: /blender[ -]?(\d+\.\d+(?:\.\d+)?)/i,
  },
  maya: {
    label: "Maya",
    icon: "maya",
    paths: {
      windows: ["{programFiles}\\Autodesk\\Maya*\\bin\\maya.exe"],
      mac: ["/Applications/Autodesk/maya*/Maya.app/Contents/MacOS/Maya"],
      linux: ["/usr/autodesk/maya*/bin/maya"],
    },
    version: /maya(\d{4}(?:\.\d+)?)/i,
  },
  houdini: {
    label: "Houdini",
    icon: "houdini",
    paths: {
      windows: ["{programFiles}\\Side Effects Software\\Houdini *\\bin\\houdini.exe"],
      mac: ["/Applications/Houdini/Houdini*/Houdini FX*.app/Contents/MacOS/houdini"],
      linux: ["/opt/hfs*/bin/houdini"],
    },
    version: /(?:houdini ?|hfs)(\d+\.\d+(?:\.\d+)?)/i,
  },
  nuke: {
    label: "Nuke",
    icon: "nuke",
    paths: {
      windows: ["{programFiles}\\Nuke*\\Nuke*.exe"],
      mac: ["/Applications/Nuke*/Nuke*.app/Contents/MacOS/Nuke*"],
      linux: ["/usr/local/Nuke*/Nuke*", "/opt/Nuke*/Nuke*"],
    },
    version: /nuke(\d+\.\d+v\d+)/i,
  },
  krita: {
    label: "Krita",
    icon: "krita",
    paths: {
      windows: ["{programFiles}\\Krita (x64)\\bin\\krita.exe"],
      mac: ["/Applications/krita.app/Contents/MacOS/krita"],
      linux: ["/usr/bin/krita", "/snap/bin/krita"],
    },
  },
  photoshop: {
    label: "Photoshop",
    icon: "photoshop",
    paths: {
      windows: ["{programFiles}\\Adobe\\Adobe Photoshop *\\Photoshop.exe"],
      mac: ["/Applications/Adobe Photoshop */Adobe Photoshop *.app/Contents/MacOS/Adobe Photoshop *"],
    },
    version: /photoshop (\d{4})/i,
  },
  premiere: {
    label: "Premiere Pro",
    icon: "premiere",
    paths: {
      windows: ["{programFiles}\\Adobe\\Adobe Premiere Pro *\\Adobe Premiere Pro.exe"],
      mac: ["/Applications/Adobe Premiere Pro */Adobe Premiere Pro *.app/Contents/MacOS/Adobe Premiere Pro *"],
    },
    version: /premiere pro (\d+(?:\.\d+)*)/i,
  },
  after_effects: {
    label: "After Effects",
    icon: "after_effects",
    paths: {
      windows: ["{programFiles}\\Adobe\\Adobe After Effects *\\Support Files\\AfterFX.exe"],
      mac: ["/Applications/Adobe After Effects */Adobe After Effects *.app/Contents/MacOS/After Effects"],
    },
    version: /after effects (\d{4})/i,
  },
  substance_painter: {
    label: "Substance 3D Painter",
    icon: "substance_painter",
    paths: {
      windows: ["{programFiles}\\Adobe\\Adobe Substance 3D Painter\\Adobe Substance 3D Painter.exe"],
      mac: ["/Applications/Adobe Substance 3D Painter.app/Contents/MacOS/Adobe Substance 3D Painter"],
    },
  },
  substance_designer: {
    label: "Substance 3D Designer",
    icon: "substance_designer",
    paths: {
      windows: ["{programFiles}\\Adobe\\Adobe Substance 3D Designer*\\Adobe Substance 3D Designer.exe"],
      mac: ["/Applications/Adobe Substance 3D Designer*.app/Contents/MacOS/Adobe Substance 3D Designer*"],
    },
    version: /substance 3d designer (\d+(?:\.\d+)*)/i,
  },
  unreal: {
    label: "Unreal Editor",
    icon: "unreal",
    paths: {
      windows: ["{programFiles}\\Epic Games\\UE_*\\Engine\\Binaries\\Win64\\UnrealEditor.exe"],
      mac: ["/Users/Shared/Epic Games/UE_*/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor"],
    },
    version: /UE_(\d+\.\d+)/,
  },
  resolve: {
    label: "DaVinci Resolve",
    icon: "resolve",
    paths: {
      windows: ["{programFiles}\\Blackmagic Design\\DaVinci Resolve\\Resolve.exe"],
      mac: ["/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/MacOS/Resolve"],
      linux: ["/opt/resolve/bin/resolve"],
    },
  },
};

export interface Install {
  key: string;
  label: string;
  icon: string;
  /** Null when the path does not tell (for example /usr/bin/blender). */
  version: string | null;
  path: string;
}

export interface ScanOptions {
  os: Os;
  /** Prepended to every location (tests scan a fake file tree). */
  fsRoot?: string;
  home?: string;
  programFiles?: string;
  catalog?: Record<string, CatalogEntry>;
  /** Studio locations from project configurations, by software key. */
  extra?: Record<string, SoftwareDef>;
}

const wildcard = (segment: string) => new RegExp(`^${segment.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");

/** Every existing file matching a location with "*" wildcards. */
async function expand(pattern: string, os: Os): Promise<string[]> {
  const separator = os === "windows" ? "\\" : "/";
  const parts = pattern.split(/[\\/]/);
  let current = [parts[0] === "" ? separator : parts[0] + separator];
  for (const [i, part] of parts.slice(1).entries()) {
    const last = i === parts.length - 2;
    const next: string[] = [];
    for (const dir of current) {
      if (!part.includes("*")) {
        next.push(dir.endsWith(separator) ? dir + part : dir + separator + part);
        continue;
      }
      const re = wildcard(part);
      const entries = await readdir(dir).catch(() => [] as string[]);
      for (const e of entries) if (re.test(e)) next.push(dir.endsWith(separator) ? dir + e : dir + separator + e);
    }
    current = next;
    if (!current.length) return [];
    if (last) break;
  }
  const out: string[] = [];
  for (const p of current) {
    const s = await stat(p).catch(() => null);
    if (s?.isFile()) out.push(p);
  }
  return out;
}

/** Orders versions like 4.10 > 4.9 and 15.0v2 > 15.0v1. */
export function compareVersions(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? -1) - (pb[i] ?? -1);
    if (d) return d;
  }
  return a.localeCompare(b);
}

/** Whether a version is allowed by a project's list of version prefixes. */
export function versionAllowed(version: string | null, allowed: readonly string[] | undefined): boolean {
  if (!allowed?.length) return true;
  if (version === null) return false;
  return allowed.some((p) => version === p || version.startsWith(`${p}.`) || version.startsWith(`${p}v`));
}

/** Finds installed programs: catalog locations plus extra ones. Newest version first per program. */
export async function scanSoftware(opts: ScanOptions): Promise<Install[]> {
  const catalog = opts.catalog ?? CATALOG;
  const fill = (p: string) =>
    p.replace("{home}", opts.home ?? homedir()).replace("{programFiles}", opts.programFiles ?? process.env.ProgramFiles ?? "C:\\Program Files");
  const root = (p: string) => (opts.fsRoot ? join(opts.fsRoot, opts.os === "windows" ? p.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/") : p) : p);
  const keys = new Set([...Object.keys(catalog), ...Object.keys(opts.extra ?? {})]);
  const found: Install[] = [];
  for (const key of keys) {
    const entry = catalog[key];
    const extra = opts.extra?.[key];
    const patterns = [...(extra?.paths?.[opts.os] ?? []), ...(entry?.paths[opts.os] ?? [])];
    const seen = new Set<string>();
    for (const pattern of patterns) {
      for (const path of await expand(root(fill(pattern)), opts.fsRoot && opts.os === "windows" ? "linux" : opts.os)) {
        if (seen.has(path)) continue;
        seen.add(path);
        const shown = opts.fsRoot ? path.slice(opts.fsRoot.length).split(sep).join("/") : path;
        const m = (entry?.version ?? /(\d+\.\d+(?:\.\d+)?)/).exec(shown);
        found.push({ key, label: extra?.label ?? entry?.label ?? key, icon: extra?.icon ?? entry?.icon ?? key, version: m?.[1] ?? null, path });
      }
    }
  }
  return found.sort((a, b) => a.key.localeCompare(b.key) || compareVersions(b.version, a.version));
}

/** The install to start for a program: the requested version, else the newest allowed one. */
export function pickInstall(installs: Install[], key: string, def: SoftwareDef | undefined, version?: string): Install | null {
  const candidates = installs.filter((i) => i.key === key && versionAllowed(i.version, def?.versions));
  if (version) return candidates.find((i) => i.version === version) ?? null;
  return candidates[0] ?? null;
}
