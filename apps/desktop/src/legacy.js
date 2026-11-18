// Names from before the product was renamed to Coreline (ADR-0035), read as fallbacks for one transition period.
// The same rules as `@coreline/shared/node` (rename.ts); the window's main process loads JavaScript only.

import { cpSync, existsSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * `CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new variable is unset.
 * @param {Record<string, string | undefined>} env
 * @param {string} name the part after the prefix, for example "AGENT_CONFIG"
 * @returns {string | undefined}
 */
export function envVar(env, name) {
  return env[`CORELINE_${name}`] ?? env[`CUETRACK_${name}`];
}

/**
 * The per-user config folder, `~/.coreline`, holding agent.json and the per-user data folders (ADR-0033).
 * When it is missing and `~/.cuetrack` exists, the old folder is renamed. Across devices it is copied and the old
 * one left. If the rename fails for another reason (on Windows an older agent may still hold its cache open), the
 * old folder is used this time and the move is tried again on the next start. After a rename, `~/.cuetrack` becomes a
 * link to the new folder (a junction on Windows), so plugins from before the rename still find agent.json.
 * @param {string} [home]
 * @param {(from: string, to: string) => void} [rename] for tests
 * @returns {string}
 */
export function configDir(home = homedir(), rename = renameSync) {
  const dir = join(home, ".coreline");
  const legacy = join(home, ".cuetrack");
  if (existsSync(dir) || !existsSync(legacy)) return dir;
  try {
    rename(legacy, dir);
  } catch (e) {
    // Another process may have moved it at the same moment.
    if (existsSync(dir)) return dir;
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "EXDEV") {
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
