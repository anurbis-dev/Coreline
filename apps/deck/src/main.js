// Coreline Deck (ADR-0047, ADR-0049): the tray app on each workstation. The tray icon shows the status and carries
// the menu; the window opens from it and is destroyed when closed, so an idle Deck runs no renderer. Deck quits only
// from the tray menu (or when the system ends the session), and its agent child stops with it. The renderer has no
// token: every server and agent call happens here, in launcher.js.

import { app, BrowserWindow, ipcMain, Menu, nativeImage, net, protocol, safeStorage, shell, Tray } from "electron";
import electronUpdater from "electron-updater";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountPage, defaultConfigPath } from "./account.js";
import { devAgentEntry } from "./agent-process.js";
import { Autostart, HIDDEN_FLAG } from "./autostart.js";
import { DECK_SCHEME, findDeckLink, parseDeckLink } from "./deep-link.js";
import { KeyStore } from "./key-store.js";
import { Launcher } from "./launcher.js";
import { readSettings, writeSettings } from "./settings.js";
import { runSmoke, smokeConfig } from "./smoke.js";
import { trayBitmap } from "./tray-icon.js";
import { runUpdateSmoke } from "./update-smoke.js";
import { macSignature, Updates, updateMode } from "./updater.js";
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
const updateSmokeAt = process.argv.indexOf("--smoke-updates");
const updateSmokeOut = updateSmokeAt >= 0 ? process.argv[updateSmokeAt + 1] : undefined;

/** How this install updates (ADR-0053): in place, a link to the download page, or not at all. */
function installMode() {
  /** @type {(cmd: string, args: string[]) => Promise<{ code: number, stderr: string }>} */
  const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, (error, _out, stderr) => resolve({ code: error ? 1 : 0, stderr: String(stderr) })));
  return updateMode({
    packaged: app.isPackaged,
    platform: process.platform,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    env: process.env,
    productName: t("app.title"),
    exists: existsSync,
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    macSignature: (bundle) => macSignature(run, bundle),
  });
}

/** @type {string} */
let configPath;
if (smokeOut || updateSmokeOut) {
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

/**
 * The Coreline plugins launched programs load (ADR-0052): `integrations` in the installer's resources, the repository's
 * integrations folder in development.
 */
function pluginsDir() {
  return app.isPackaged ? join(process.resourcesPath, "integrations") : fileURLToPath(new URL("../../../integrations", import.meta.url));
}

/** How the agent runs: the bundle from the installer's resources when packaged, the TypeScript source in development. */
function agentOptions() {
  const entry = app.isPackaged ? join(process.resourcesPath, "agent", "agent.cjs") : devAgentEntry;
  return { entry, execPath: process.execPath, execArgv: ["--no-warnings=ExperimentalWarning"], env: { ...process.env, CORELINE_PLUGINS_DIR: pluginsDir() } };
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** @type {import("./programs.js").ProgramsFeed | null} */
let feed = null;
let quitting = false;
/** A link macOS delivered before the app was ready. @type {string | null} */
let pendingLink = null;

if (updateSmokeOut) {
  // The update check against a stub feed (ADR-0053): no window, no agent, no single-instance lock.
  void app.whenReady().then(async () => {
    const code = await runUpdateSmoke({
      out: updateSmokeOut,
      current: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      mode: await installMode(),
      updater: () => electronUpdater.autoUpdater,
      versions: { electron: process.versions.electron, deck: app.getVersion() },
    }).catch((error) => {
      console.error("coreline deck: update smoke failed", error);
      return 1;
    });
    app.exit(code);
  });
} else if (!app.requestSingleInstanceLock()) {
  // Another Deck runs for this user: it opens its window (second-instance below), this one ends.
  app.exit(0);
} else {
  const keys = new KeyStore({ file: join(app.getPath("userData"), "api-key.bin"), safeStorage, warn: (m) => console.warn(m) });
  const launcher = new Launcher({ configPath, keys, agent: agentOptions() });
  const settingsFile = join(app.getPath("userData"), "settings.json");
  const autostart = new Autostart({ loginItems: app, name: t("app.title"), comment: t("app.comment") });
  const updates = new Updates({
    current: app.getVersion(),
    mode: "off",
    platform: process.platform,
    arch: process.arch,
    session: () => (launcher.session ? { server: launcher.session.server, apiKey: launcher.session.apiKey } : null),
    updater: () => electronUpdater.autoUpdater,
    log: (m) => console.warn(m),
  });
  /** The server a `coreline-deck://sign-in` link named, shown in the sign-in form while signed out. */
  let linkedServer = "";
  /** Resolves once the stored session is loaded; every handler waits for it. */
  /** @type {Promise<void>} */
  let booted = Promise.resolve();

  const windowState = () => {
    const state = launcher.state();
    return {
      ...state,
      server: !state.signedIn && linkedServer ? linkedServer : state.server,
      keyNotice: keys.protection ? !keys.protection.protected : false,
      update: updates.state(),
    };
  };

  /** A `coreline-deck://` link from the download page: open the window with the sign-in form filled in. */
  const openLink = (/** @type {string | null} */ link) => {
    const parsed = link ? parseDeckLink(link) : null;
    if (!parsed) return false;
    linkedServer = parsed.server;
    openWindow();
    sendState();
    return true;
  };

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
      (project) => {
        if (win && !win.isDestroyed()) win.webContents.send("software-changed", { project });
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
    const update = updates.state();
    const key = JSON.stringify([state.status, state.user?.name, state.task, update.status, update.version, update.required]);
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
    const download = update.downloadPage;
    if (update.status === "ready" && update.version) items.push({ type: "separator" }, { label: t("tray.restartToUpdate", { version: update.version }), click: () => void quit(true) });
    else if (update.status === "available" && update.version && download) items.push({ type: "separator" }, { label: t("tray.updateAvailable", { version: update.version }), click: () => void shell.openExternal(download) });
    else if (update.required && download) items.push({ type: "separator" }, { label: t("tray.updateRequired"), click: () => void shell.openExternal(download) });
    items.push({ type: "separator" });
    if (state.signedIn) items.push({ label: t("tray.signOut"), click: () => void launcher.signOut() });
    items.push({ label: t("tray.quit"), click: () => void quit() });
    tray.setContextMenu(Menu.buildFromTemplate(items));
  };

  /** @param {boolean} [restart] start the downloaded update and Deck again afterwards */
  const quit = async (restart = false) => {
    if (quitting) return;
    quitting = true;
    updates.stop();
    feed?.close();
    closeWindow();
    // The agent stops when its stdin closes; it is killed only if it has not exited within 5 s.
    await launcher.quit().catch(() => null);
    tray?.destroy();
    // A downloaded update installs when Deck quits (ADR-0053); the updater quits the app itself.
    if (updates.install(restart)) {
      setTimeout(() => app.exit(0), 15_000).unref();
      return;
    }
    app.exit(0);
  };

  launcher.on("change", () => {
    updateTray();
    sendState();
    updates.sessionChanged();
  });
  updates.on("change", () => {
    updateTray();
    sendState();
  });
  launcher.agent.on("ready", () => followPrograms());

  app.on("second-instance", (_event, argv) => {
    if (!openLink(findDeckLink(argv))) openWindow();
  });
  // macOS hands links to the running app.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) openLink(url);
    else pendingLink = url;
  });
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
  ipcMain.handle("local-login", async (_event, server) => launcher.localLogin(server));
  ipcMain.handle("sign-out", async () => {
    await booted;
    return launcher.signOut();
  });
  ipcMain.handle("projects", async () => {
    await booted;
    const result = await launcher.projects();
    if (!result.ok) return result;
    const key = launcher.sessionKey();
    const last = key ? (await readSettings(settingsFile)).lastProject?.[key] : undefined;
    return { ...result, last: Number.isInteger(last) ? last : null };
  });
  // The window remembers the project it shows, per server and user (ADR-0052).
  ipcMain.handle("choose-project", async (_event, projectId) => {
    await booted;
    const key = launcher.sessionKey();
    if (!key || !Number.isInteger(projectId)) return { ok: false, code: "invalid", message: "project is required" };
    const settings = await readSettings(settingsFile);
    await writeSettings(settingsFile, { ...settings, lastProject: { ...settings.lastProject, [key]: projectId } });
    return { ok: true };
  });
  ipcMain.handle("software", async (_event, projectId, rescan) => {
    await booted;
    return launcher.software(projectId, rescan === true);
  });
  ipcMain.handle("launch", async (_event, body) => {
    await booted;
    return launcher.launch(body);
  });
  ipcMain.handle("programs", async () => {
    await booted;
    followPrograms();
  });
  ipcMain.handle("install-update", async () => {
    if (updates.state().status !== "ready") return { ok: false, code: "invalid", message: "no update is ready" };
    void quit(true);
    return { ok: true };
  });
  ipcMain.handle("open-download", async () => {
    const page = updates.state().downloadPage;
    if (page) await shell.openExternal(page);
    return { ok: Boolean(page) };
  });
  // "Set a new password" (ADR-0054): the server's My account page in the browser, for the server typed in the form.
  ipcMain.handle("open-account", async (_event, server) => {
    let page;
    try {
      page = accountPage(String(server ?? ""));
    } catch {
      return { ok: false };
    }
    await shell.openExternal(page);
    return { ok: true };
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
    // Links from the download page start Deck (ADR-0053); the installer registers the scheme, this keeps it current.
    try {
      if (app.isPackaged && !app.isDefaultProtocolClient(DECK_SCHEME)) app.setAsDefaultProtocolClient(DECK_SCHEME);
    } catch (error) {
      console.warn("coreline deck: could not register coreline-deck links", error);
    }
    const mode = await installMode();
    updates.current = { ...updates.current, mode: mode.mode, reason: mode.reason };
    updates.start();
    updates.sessionChanged();
    if (openLink(pendingLink ?? findDeckLink(process.argv))) return;
    const atLogin = process.platform === "darwin" && /** @type {{ wasOpenedAtLogin?: boolean }} */ (app.getLoginItemSettings()).wasOpenedAtLogin === true;
    if (!hidden && !atLogin) openWindow();
  });
}
