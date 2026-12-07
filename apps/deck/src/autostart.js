// Start with the system (ADR-0047): on by default, a switch in the window. Windows and macOS use the OS login items
// through Electron; Linux has no such API in Electron, so Deck writes an XDG autostart entry
// (~/.config/autostart/coreline-deck.desktop), which GNOME, KDE, Xfce and the other desktops read at login.
// Started this way, Deck stays in the tray without opening its window (`--hidden`).

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The argument Deck gets when the system starts it: stay in the tray. */
export const HIDDEN_FLAG = "--hidden";

/**
 * Quotes one argument of an Exec line as the Desktop Entry Specification asks: in double quotes, with `"`, `` ` ``,
 * `$` and `\` escaped by a backslash, and `%` doubled (field codes).
 * @param {string} arg
 */
export function quoteExecArg(arg) {
  return `"${arg.replace(/(["`$\\])/g, "\\$1").replace(/%/g, "%%")}"`;
}

/**
 * The XDG autostart entry that starts Deck in the tray at login.
 * @param {{ exec: string, name: string, comment: string }} opts
 */
export function desktopEntry(opts) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${opts.name}`,
    `Comment=${opts.comment}`,
    `Exec=${quoteExecArg(opts.exec)} ${HIDDEN_FLAG}`,
    "Icon=coreline-deck",
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 */
export function linuxAutostartPath(env = process.env, home = homedir()) {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "autostart", "coreline-deck.desktop");
}

/**
 * @typedef {{
 *   getLoginItemSettings(options?: { path?: string, args?: string[] }): { openAtLogin: boolean },
 *   setLoginItemSettings(settings: { openAtLogin: boolean, path?: string, args?: string[] }): void,
 * }} LoginItems
 */

export class Autostart {
  /**
   * @param {{ loginItems: LoginItems, platform?: NodeJS.Platform, execPath?: string, env?: NodeJS.ProcessEnv, home?: string, name: string, comment: string }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.platform = opts.platform ?? process.platform;
    const env = opts.env ?? process.env;
    // An AppImage runs from a temporary mount; $APPIMAGE is the file the person keeps.
    this.exec = env.APPIMAGE || opts.execPath || process.execPath;
    this.file = linuxAutostartPath(env, opts.home);
  }

  /** @returns {Promise<boolean>} */
  async get() {
    if (this.platform === "linux") {
      try {
        const text = await readFile(this.file, "utf8");
        return !/^X-GNOME-Autostart-enabled=false$/m.test(text) && !/^Hidden=true$/m.test(text);
      } catch {
        return false;
      }
    }
    return this.opts.loginItems.getLoginItemSettings(this.platform === "win32" ? { path: this.exec, args: [HIDDEN_FLAG] } : {}).openAtLogin;
  }

  /** @param {boolean} on */
  async set(on) {
    if (this.platform === "linux") {
      if (!on) return void (await rm(this.file, { force: true }));
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file, desktopEntry({ exec: this.exec, name: this.opts.name, comment: this.opts.comment }), { mode: 0o644 });
      return;
    }
    if (this.platform === "win32") {
      this.opts.loginItems.setLoginItemSettings({ openAtLogin: on, path: this.exec, args: [HIDDEN_FLAG] });
      return;
    }
    this.opts.loginItems.setLoginItemSettings({ openAtLogin: on });
  }
}
