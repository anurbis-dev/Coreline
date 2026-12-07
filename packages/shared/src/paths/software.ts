// Software of a project configuration (ADR-0018, ADR-0051): known programs, Coreline integrations, enabled plugins.
// Pure and browser-safe: the web admin panel, the agent, and Coreline Deck use one definition.

import type { SoftwareDef } from "./template.ts";
import { problem, type ConfigProblem } from "./problems.ts";

/** The plugin key of Coreline's own integration for a host program. */
export const CORELINE_PLUGIN = "coreline";

/**
 * Software keys Coreline ships an integration for (`integrations/<key>`). Missing `plugins` means
 * `["coreline"]` for these and `[]` for every other program.
 */
export const CORELINE_INTEGRATIONS: readonly string[] = ["blender", "houdini", "maya", "photoshop", "premiere", "substance_designer", "substance_painter"];

/**
 * Programs the agent's detection catalog knows (`apps/agent/src/software.ts`), by software key, with the label shown
 * when the configuration sets none. Any other key is a studio program and needs `paths`.
 */
export const KNOWN_SOFTWARE: Readonly<Record<string, { label: string }>> = {
  blender: { label: "Blender" },
  maya: { label: "Maya" },
  houdini: { label: "Houdini" },
  nuke: { label: "Nuke" },
  krita: { label: "Krita" },
  photoshop: { label: "Photoshop" },
  premiere: { label: "Premiere Pro" },
  after_effects: { label: "After Effects" },
  substance_painter: { label: "Substance 3D Painter" },
  substance_designer: { label: "Substance 3D Designer" },
  unreal: { label: "Unreal Editor" },
  resolve: { label: "DaVinci Resolve" },
};

/** Whether Coreline has an integration for this software key. */
export function hasCorelineIntegration(softwareKey: string): boolean {
  return CORELINE_INTEGRATIONS.includes(softwareKey);
}

/**
 * Plugin keys that can be enabled for a program. Today only Coreline's integration; studio plugins from a top-level
 * `plugins` catalog join this list when that catalog is built (ADR-0051).
 */
export function availablePlugins(softwareKey: string): string[] {
  return hasCorelineIntegration(softwareKey) ? [CORELINE_PLUGIN] : [];
}

/**
 * Plugins enabled for a program in a project: the entry's `plugins`, or the default when it has none
 * (`["coreline"]` when Coreline has an integration for the key, else none). An empty list disables them all.
 */
export function enabledPlugins(softwareKey: string, entry: Pick<SoftwareDef, "plugins"> | null | undefined): string[] {
  const list = entry?.plugins;
  if (Array.isArray(list)) return [...new Set(list.filter((p): p is string => typeof p === "string"))];
  return availablePlugins(softwareKey);
}

/** The label people see for a program: the configuration's, the catalog's, or the key. */
export function softwareLabel(softwareKey: string, entry: Pick<SoftwareDef, "label"> | null | undefined): string {
  return (typeof entry?.label === "string" && entry.label) || KNOWN_SOFTWARE[softwareKey]?.label || softwareKey;
}

/** Problems with an entry's `plugins` (empty when valid or absent), in English. */
export function pluginProblems(softwareKey: string, plugins: unknown): string[] {
  return pluginIssues(softwareKey, plugins).map((p) => p.message);
}

/** The same checks as `pluginProblems`, with stable codes for translation. */
export function pluginIssues(softwareKey: string, plugins: unknown): ConfigProblem[] {
  if (plugins === undefined) return [];
  const software = softwareKey;
  if (!Array.isArray(plugins) || plugins.some((p) => typeof p !== "string")) return [problem("pluginsNotList", { software }, `software "${software}" plugins must be a list of plugin keys`)];
  const problems: ConfigProblem[] = [];
  const available = availablePlugins(software);
  const seen = new Set<string>();
  for (const p of plugins as string[]) {
    if (seen.has(p)) problems.push(problem("pluginTwice", { software, plugin: p }, `software "${software}" lists plugin "${p}" twice`));
    seen.add(p);
    if (available.includes(p)) continue;
    if (p === CORELINE_PLUGIN) {
      const integrations = CORELINE_INTEGRATIONS.join(", ");
      problems.push(problem("pluginNoIntegration", { software, integrations }, `software "${software}" has no Coreline integration; Coreline has one for ${integrations}`));
    } else problems.push(problem("pluginUnknown", { software, plugin: p }, `software "${software}" uses unknown plugin "${p}"`));
  }
  return problems;
}
