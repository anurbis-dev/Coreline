// Plugins a launched program loads (ADR-0052). A project's pipeline configuration enables plugins per software
// (`software.<key>.plugins`, ADR-0051); "coreline" is the Coreline integration of that host, shipped with Deck in the
// `integrations` folder. When it is enabled, the agent's launch makes the program load it without a manual install,
// through the host's own search-path variables (or, for Blender, a startup script argument). Everything here is pure:
// it builds the environment and arguments and never touches the disk, so every host is tested without the host.

import { posix, win32 } from "node:path";
import type { Os, SoftwareDef } from "@coreline/shared";

/** The Coreline integration's plugin key. */
export const CORELINE_PLUGIN = "coreline";

/** Software keys Coreline has an integration for (integrations/<key>). Contract of ADR-0051 until the shared helper lands. */
export const INTEGRATED_SOFTWARE: readonly string[] = ["blender", "maya", "houdini", "substance_painter", "substance_designer", "photoshop", "premiere"];

/**
 * Enabled plugin keys of one software entry (ADR-0051): its `plugins` list when present (empty disables every plugin),
 * else `["coreline"]` for software Coreline integrates and nothing for the rest.
 */
export function enabledPlugins(softwareKey: string, entry: (SoftwareDef & { plugins?: unknown }) | null | undefined): string[] {
  const listed = entry?.plugins;
  if (Array.isArray(listed)) return [...new Set(listed.filter((p): p is string => typeof p === "string" && p !== ""))];
  return INTEGRATED_SOFTWARE.includes(softwareKey) ? [CORELINE_PLUGIN] : [];
}

/**
 * How a plugin gets into the program:
 * - `auto`: the launch adds it (environment or arguments), nothing to install;
 * - `manual`: the host cannot be told by the launch (UXP panels in Photoshop and Premiere), it must be installed once;
 * - `unavailable`: this Deck does not carry the plugin files (an agent run without them), or the key is not a plugin
 *   Coreline ships (a studio's own plugin name), so nothing is added.
 */
export type PluginLoading = "auto" | "manual" | "unavailable";

export interface PluginStatus {
  key: string;
  loading: PluginLoading;
}

/** What a host's injection adds: path-list variables to prepend an entry to, and arguments. */
interface HostInjection {
  prepend?: Record<string, string>;
  args?: string[];
}

/** Per host: how the Coreline plugin is loaded, from the integrations folder. Hosts not listed are `manual`. */
const HOSTS: Record<string, (dir: (...parts: string[]) => string) => HostInjection> = {
  // Blender ignores PYTHONPATH and BLENDER_USER_SCRIPTS would hide the artist's own add-ons, so a startup script
  // enables the add-on from Deck's folder for this session only (it is not written into the preferences).
  blender: (dir) => ({ args: ["--python", dir("blender", "deck_startup.py")] }),
  // Maya puts MAYA_SCRIPT_PATH on sys.path and runs every userSetup.py there: integrations/maya/coreline has one.
  maya: (dir) => ({ prepend: { MAYA_SCRIPT_PATH: dir("maya", "coreline") } }),
  // The package file adds integrations/houdini to HOUDINI_PATH and PYTHONPATH (shelf, Python Panel, module).
  houdini: (dir) => ({ prepend: { HOUDINI_PACKAGE_DIR: dir("houdini", "packages") } }),
  // Painter starts every module in <path>/startup of each SUBSTANCE_PAINTER_PLUGINS_PATH entry.
  substance_painter: (dir) => ({ prepend: { SUBSTANCE_PAINTER_PLUGINS_PATH: dir("substance_painter", "painter_plugins") } }),
  // Designer loads Python plugins from every SBS_DESIGNER_PYTHON_PATH entry.
  substance_designer: (dir) => ({ prepend: { SBS_DESIGNER_PYTHON_PATH: dir("substance_designer") } }),
};

/** How the Coreline plugin of one software loads: `auto` for the hosts above, `manual` for other integrated ones. */
export function corelineLoading(softwareKey: string, pluginsDir: string | null): PluginLoading {
  if (!INTEGRATED_SOFTWARE.includes(softwareKey)) return "unavailable";
  if (!HOSTS[softwareKey]) return "manual";
  return pluginsDir ? "auto" : "unavailable";
}

/** The status of every enabled plugin of a software entry, for Deck's window and launch answers. */
export function pluginStatuses(softwareKey: string, entry: SoftwareDef | null | undefined, pluginsDir: string | null): PluginStatus[] {
  return enabledPlugins(softwareKey, entry).map((key) => ({ key, loading: key === CORELINE_PLUGIN ? corelineLoading(softwareKey, pluginsDir) : "unavailable" }));
}

/** Finds a variable the way the OS does: names are case-insensitive on Windows. */
function lookup(env: Record<string, string | undefined>, name: string, os: Os): { key: string; value: string | undefined } {
  if (name in env || os !== "windows") return { key: name, value: env[name] };
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return key === undefined ? { key: name, value: undefined } : { key, value: env[key] };
}

/** `entry` in front of a path list, unless the list already has it. Empty parts are kept: they can mean something. */
export function prependPath(list: string | undefined, entry: string, os: Os): string {
  const sep = os === "windows" ? ";" : ":";
  if (list === undefined || list === "") return entry;
  const same = (a: string) => (os === "windows" ? a.toLowerCase() === entry.toLowerCase() : a === entry);
  if (list.split(sep).some(same)) return list;
  return `${entry}${sep}${list}`;
}

export interface LaunchPlugins {
  /** The full environment for the child: `base` with the plugin variables added. */
  env: Record<string, string | undefined>;
  /** Arguments the plugins need, to go before the project's own. */
  args: string[];
  plugins: PluginStatus[];
}

/**
 * The environment and arguments a launch of `softwareKey` gets for the plugins the project enables. `base` is the
 * environment already built (the agent's own plus the project's `env`), so studio values are prepended to, never
 * replaced. A disabled or unavailable plugin adds nothing.
 */
export function launchPlugins(opts: {
  softwareKey: string;
  entry: SoftwareDef | null | undefined;
  /** The integrations folder Deck ships, or null when this agent has none. */
  pluginsDir: string | null;
  os: Os;
  base: Record<string, string | undefined>;
}): LaunchPlugins {
  const plugins = pluginStatuses(opts.softwareKey, opts.entry, opts.pluginsDir);
  const env = { ...opts.base };
  const host = HOSTS[opts.softwareKey];
  if (!host || !opts.pluginsDir || !plugins.some((p) => p.key === CORELINE_PLUGIN && p.loading === "auto")) return { env, args: [], plugins };
  const path = opts.os === "windows" ? win32 : posix;
  const root = opts.pluginsDir;
  const injection = host((...parts) => path.join(root, ...parts));
  for (const [name, entry] of Object.entries(injection.prepend ?? {})) {
    const found = lookup(env, name, opts.os);
    env[found.key] = prependPath(found.value, entry, opts.os);
  }
  return { env, args: injection.args ?? [], plugins };
}
