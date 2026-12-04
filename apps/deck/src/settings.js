// Deck's own settings, in its folder (Electron's userData), not in agent.json, which the agent and plugins share.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * @typedef {{ autostart?: boolean, lastProject?: Record<string, number> }} Settings
 *   `autostart`: missing until Deck has applied the default (on) once, so a later "off" is kept.
 *   `lastProject`: the project the window showed last, per server and user (`<server>|<user id>`).
 */

/**
 * @param {string} file
 * @returns {Promise<Settings>}
 */
export async function readSettings(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} file
 * @param {Settings} settings
 */
export async function writeSettings(file, settings) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(settings, null, 2));
}
