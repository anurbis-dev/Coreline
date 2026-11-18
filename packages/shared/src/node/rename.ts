// Names from before the product was renamed to Coreline (ADR-0035), read as fallbacks for one transition period.

import { cpSync, existsSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ENV_PREFIX = "CORELINE_";
/** Deprecated: read only when the CORELINE_ variable is unset. */
export const LEGACY_ENV_PREFIX = "CUETRACK_";

/**
 * `CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new variable is unset.
 * @param name the part after the prefix, for example "SERVER"
 */
export function envVar(env: Record<string, string | undefined>, name: string): string | undefined {
  return env[ENV_PREFIX + name] ?? env[LEGACY_ENV_PREFIX + name];
}

/** Both names of a variable, for environments handed to other programs that may still read the old one. */
export function envPair(name: string, value: string): Record<string, string> {
  return { [ENV_PREFIX + name]: value, [LEGACY_ENV_PREFIX + name]: value };
}

export const CONFIG_DIR = ".coreline";
export const LEGACY_CONFIG_DIR = ".cuetrack";

/**
 * The per-user config folder, `~/.coreline` (agent.json, cli.json, the agent's per-user data folders).
 * When it is missing and `~/.cuetrack` exists, the old folder is renamed. Across devices it is copied and the old
 * one left. If the rename fails for another reason (on Windows an older agent may still hold its cache open), the
 * old folder is used this time and the move is tried again on the next start. After a rename, `~/.cuetrack` becomes a
 * link to the new folder (a junction on Windows), so plugins from before the rename still find agent.json.
 */
export function configDir(home: string = homedir(), rename: (from: string, to: string) => void = renameSync): string {
  const dir = join(home, CONFIG_DIR);
  const legacy = join(home, LEGACY_CONFIG_DIR);
  if (existsSync(dir) || !existsSync(legacy)) return dir;
  try {
    rename(legacy, dir);
  } catch (e) {
    // Another process may have moved it at the same moment.
    if (existsSync(dir)) return dir;
    if ((e as NodeJS.ErrnoException).code === "EXDEV") {
      cpSync(legacy, dir, { recursive: true, preserveTimestamps: true });
      return dir;
    }
    return legacy;
  }
  try {
    symlinkSync(dir, legacy, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // Without the link, plugins from before the rename need reinstalling; the new ones read ~/.coreline.
  }
  return dir;
}
