// Coreline Deck (ADR-0047, ADR-0049): the tray app on each workstation. The tray icon shows the status and carries
// the menu; the window opens from it and is destroyed when closed, so an idle Deck runs no renderer. Deck quits only
// from the tray menu (or when the system ends the session), and its agent child stops with it. The renderer has no
// token: every server and agent call happens here, in launcher.js.

import { app, BrowserWindow, ipcMain, Menu, nativeImage, net, protocol, safeStorage, Tray } from "electron";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultConfigPath } from "./account.js";
import { devAgentEntry } from "./agent-process.js";
import { Autostart, HIDDEN_FLAG } from "./autostart.js";
import { KeyStore } from "./key-store.js";
import { Launcher } from "./launcher.js";
import { readSettings, writeSettings } from "./settings.js";
import { runSmoke, smokeConfig } from "./smoke.js";
import { trayBitmap } from "./tray-icon.js";
import { createTranslator } from "./ui/i18n.js";
import en from "./locales/en.json" with { type: "json" };

const t = createTranslator(/** @type {Record<string, string>} */ (en));
const uiRoot = fileURLToPath(new URL(".", import.meta.url));

// The window is a small plain page: software rendering draws it fine, and without a hardware GPU process an idle Deck
// uses about 60 MB less (measured on Windows, ADR-0049). It also runs the same on headless and remote desktops.
app.disableHardwareAcceleration();
// Started by the system at login: stay in the tray.
const hidden = process.argv.includes(HIDDEN_FLAG);
const smokeAt = process.argv.indexOf("--smoke");
const smokeOut = smokeAt >= 0 ? process.argv[smokeAt + 1] : process.env.CORELINE_DECK_SMOKE;

/** @type {string} */
let configPath;
if (smokeOut) {
  // A throwaway folder for Deck's own files and the agent config: the smoke check never touches the person's setup.
  const dir = mkdtempSync(join(tmpdir(), "coreline-deck-smoke-"));
  app.setPath("userData", join(dir, "deck"));
  configPath = join(dir, "config", "agent.json");
} else {
  configPath = defaultConfigPath();
}

// A standard scheme gives the window one origin, so its modules and the CSP agree.
// file:// would treat every file as a different origin and the page would stay blank.
protocol.registerSchemesAsPrivileged([{ scheme: "coreline", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);

/** @type {Record<string, string>} */
const uiTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function serveUi() {
  protocol.handle("coreline", async (request) => {
    const url = new URL(request.url);
    let relative;
    try {
      relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const file = normalize(join(uiRoot, relative));
    const root = normalize(uiRoot.endsWith(sep) ? uiRoot : uiRoot + sep);
    if (file !== normalize(uiRoot) && !file.startsWith(root)) return new Response("forbidden", { status: 403 });
    const response = await net.fetch(pathToFileURL(file).href);
    const type = uiTypes[extname(file)];
    if (!type) return response;
    const headers = new Headers(response.headers);
    headers.set("content-type", type);
    return new Response(response.body, { status: response.status, headers });
  });
}

/** How the agent runs: the bundle from the installer's resources when packaged, the TypeScript source in development. */
function agentOptions() {
  const entry = app.isPackaged ? join(process.resourcesPath, "agent", "agent.cjs") : devAgentEntry;
  return { entry, execPath: process.execPath, execArgv: ["--no-warnings=ExperimentalWarning"] };
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** @type {import("./programs.js").ProgramsFeed | null} */
let feed = null;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  // Another Deck runs for this user: it opens its window (second-instance below), this one ends.
  app.exit(0);
} else {
  const keys = new KeyStore({ file: join(app.getPath("userData"), "api-key.bin"), safeStorage, warn: (m) => console.warn(m) });
  const launcher = new Launcher({ configPath, keys, agent: agentOptions() });
  const settingsFile = join(app.getPath("userData"), "settings.json");
  const autostart = new Autostart({ loginItems: app, name: t("app.title"), comment: t("app.comment") });
  /** Resolves once the stored session is loaded; every handler waits for it. */
  /** @type {Promise<void>} */
  let booted = Promise.resolve();

  const windowState = () => ({ ...launcher.state(), keyNotice: keys.protection ? !keys.protection.protected : false });

  const sendState = () => {
    if (win && !win.isDestroyed()) win.webContents.send("state", windowState());
  };

  /** Follows connected programs while the window is open and an agent runs. */
  const followPrograms = () => {
    feed?.close();
    feed = null;
    if (!win || win.isDestroyed()) return;
    const next = launcher.programs(
      (list) => {
        if (win && !win.isDestroyed()) win.webContents.send("programs", { running: true, list });
      },
      () => {
        if (feed === next) feed = null;
        if (win && !win.isDestroyed()) win.webContents.send("programs", { running: false, list: [] });
      },
    );
    if (!next) {
      win.webContents.send("programs", { running: false, list: [] });
      return;
    }
    feed = next;
    next.start().catch(() => {
      if (feed === next) feed = null;
      next.close();
    });
  };

  const openWindow = () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return win;
    }
    const created = new BrowserWindow({
      width: 480,
      height: 680,
      minWidth: 320,
      minHeight: 360,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: "#f6f7f9",
      title: t("app.title"),
      icon: nativeImage.createFromBitmap(trayBitmap(64, launcher.status()), { width: 64, height: 64 }),
      webPreferences: {
        preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Closed windows are destroyed, so nothing is kept warm in the background.
        backgroundThrottling: true,
        spellcheck: false,
      },
    });
    win = created;
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    created.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith("coreline://deck/")) event.preventDefault();
    });
    created.once("ready-to-show", () => {
      if (!smokeOut) created.show();
    });
    // Closing destroys the window (the default), and its renderer with it: an idle Deck keeps only the tray.
    created.on("closed", () => {
      if (win === created) win = null;
      feed?.close();
      feed = null;
    });
    void created.loadURL("coreline://deck/ui/index.html");
    return created;
  };

  const closeWindow = () => {
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
  };

  /** @type {string} */
  let lastTray = "";
  const updateTray = () => {
    if (!tray || tray.isDestroyed()) return;
    const state = launcher.state();
    const key = JSON.stringify([state.status, state.user?.name, state.task]);
    if (key === lastTray) return;
    lastTray = key;
    tray.setImage(nativeImage.createFromBitmap(trayBitmap(32, state.status), { width: 32, height: 32, scaleFactor: 2 }));
    const statusText = t(`status.${state.status}`);
    tray.setToolTip(state.user ? `${t("app.title")}: ${statusText} (${state.user.name})` : `${t("app.title")}: ${statusText}`);
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = [
      { label: state.user ? `${statusText} · ${state.user.name}` : statusText, enabled: false },
      { label: t("tray.open"), click: () => void openWindow() },
    ];
    if (state.task) items.push({ label: t("tray.activeTask", { name: state.task.name }), enabled: false });
    items.push({ type: "separator" });
    if (state.signedIn) items.push({ label: t("tray.signOut"), click: () => void launcher.signOut() });
    items.push({ label: t("tray.quit"), click: () => void quit() });
    tray.setContextMenu(Menu.buildFromTemplate(items));
  };

  const quit = async () => {
    if (quitting) return;
    quitting = true;
    feed?.close();
    closeWindow();
    // The agent stops when its stdin closes; it is killed only if it has not exited within 5 s.
    await launcher.quit().catch(() => null);
    tray?.destroy();
    app.exit(0);
  };

  launcher.on("change", () => {
    updateTray();
    sendState();
  });
  launcher.agent.on("ready", () => followPrograms());

  app.on("second-instance", () => void openWindow());
  // The tray app keeps running with no window.
  app.on("window-all-closed", () => {});
  // The system ends the session, or Cmd+Q on macOS: stop the agent first.
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });

  ipcMain.handle("state", async () => {
    await booted;
    return windowState();
  });
  ipcMain.handle("sign-in", async (_event, body) => {
    await booted;
    return launcher.signIn(body);
  });
  ipcMain.handle("sign-out", async () => {
    await booted;
    return launcher.signOut();
  });
  ipcMain.handle("projects", async () => {
    await booted;
    return launcher.projects();
  });
  ipcMain.handle("software", async (_event, projectId) => {
    await booted;
    return launcher.software(projectId);
  });
  ipcMain.handle("launch", async (_event, body) => {
    await booted;
    return launcher.launch(body);
  });
  ipcMain.handle("programs", async () => {
    await booted;
    followPrograms();
  });
  ipcMain.handle("settings", async () => ({ autostart: await autostart.get().catch(() => false), canAutostart: app.isPackaged }));
  ipcMain.handle("set-autostart", async (_event, on) => {
    try {
      await autostart.set(on === true);
      await writeSettings(settingsFile, { ...(await readSettings(settingsFile)), autostart: on === true });
      return { ok: true, autostart: await autostart.get() };
    } catch (error) {
      return { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
    }
  });

  void app.whenReady().then(async () => {
    if (smokeOut) {
      // The dummy key sits in agent.json, as an ADR-0033 window left it, so the start also checks its move.
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(smokeConfig(), null, 2), { mode: 0o600 });
    }
    await keys.check();
    serveUi();
    tray = new Tray(nativeImage.createFromBitmap(trayBitmap(32, "signedOut"), { width: 32, height: 32, scaleFactor: 2 }));
    tray.on("click", () => void openWindow());
    updateTray();
    booted = launcher.boot().catch((error) => console.error("coreline deck: start failed", error));
    // The agent's server connection and the active task, for the tray. Localhost calls, a few per minute.
    setInterval(() => void launcher.poll(), 15_000);

    if (smokeOut) {
      await booted;
      const code = await runSmoke({
        out: smokeOut,
        configPath,
        launcher,
        keys,
        tray: () => tray,
        openWindow,
        closeWindow,
        metrics: () => app.getAppMetrics(),
        versions: { electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome, deck: app.getVersion() },
      });
      quitting = true;
      tray?.destroy();
      app.exit(code);
      return;
    }

    // Start with the system is on by default for an installed Deck; a development run never registers itself.
    const settings = await readSettings(settingsFile);
    if (app.isPackaged && settings.autostart === undefined) {
      await autostart.set(true).catch((error) => console.warn("coreline deck: could not turn on start with the system", error));
      await writeSettings(settingsFile, { ...settings, autostart: true });
    }
    const atLogin = process.platform === "darwin" && /** @type {{ wasOpenedAtLogin?: boolean }} */ (app.getLoginItemSettings()).wasOpenedAtLogin === true;
    if (!hidden && !atLogin) openWindow();
  });
}
