// Coreline Deck (ADR-0047, ADR-0049): the tray app on each workstation. The tray icon shows the status and carries
// the menu; the window opens from it and is destroyed when closed, so an idle Deck runs no renderer. Deck quits only
// from the tray menu (or when the system ends the session), and its agent child stops with it. The renderer has no
// token: every server and agent call happens here, in launcher.js.

import { app, BrowserWindow, ipcMain, Menu, nativeImage, net, protocol, safeStorage, shell, Tray } from "electron";
import electronUpdater from "electron-updater";
import { execFile, spawn } from "node:child_process";
import * as fsSync from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountPage, defaultConfigPath } from "./account.js";
import { devAgentEntry } from "./agent-process.js";
import { Autostart, HIDDEN_FLAG } from "./autostart.js";
import { DECK_SCHEME, findDeckLink, parseDeckLink } from "./deep-link.js";
import { loadDevice } from "./device.js";
import { KeyStore } from "./key-store.js";
import { Launcher } from "./launcher.js";
import { readSettings, writeSettings } from "./settings.js";
import { runSmoke, smokeConfig } from "./smoke.js";
import { trayBitmap } from "./tray-icon.js";
import { finishApplySmoke, runApplySmoke, runUpdateSmoke } from "./update-smoke.js";
import { installAppImage, installNow, macBundle, macReadOnly, relaunchArgs, Updates, updateMode } from "./updater.js";
import { MacZipUpdater, relocate } from "./mac-updater.js";
import { isUxpHost, Panels, UXP_HOSTS } from "./uxp-panels.js";
import { createTranslator, languageFor, messagesFor, preferredLanguages } from "./ui/i18n.js";
import en from "./locales/en.json" with { type: "json" };
import ru from "./locales/ru.json" with { type: "json" };

/** The system's languages, most wanted first; Intl's default locale when Electron cannot say (ADR-0115). */
function systemLanguages() {
  try {
    const languages = app.getPreferredSystemLanguages();
    if (languages.length) return languages;
  } catch {
    // Fall through to Intl.
  }
  return [Intl.DateTimeFormat().resolvedOptions().locale];
}

const catalogs = { en, ru };
/** The language Deck speaks: the account's choice when signed in, else the system's (ADR-0120). */
let language = languageFor(systemLanguages(), catalogs);
let t = createTranslator(messagesFor(systemLanguages(), catalogs));
/**
 * Switches Deck's own strings to the account language (null: the system's). True when the language changed.
 * @param {string | null} account
 */
function followAccountLanguage(account) {
  const preferred = preferredLanguages(account, systemLanguages());
  const next = languageFor(preferred, catalogs);
  if (next === language) return false;
  language = next;
  t = createTranslator(messagesFor(preferred, catalogs));
  return true;
}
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
const applySmokeAt = process.argv.indexOf("--smoke-apply-update");
const applySmokeDir = applySmokeAt >= 0 ? process.argv[applySmokeAt + 1] : undefined;

/**
 * Runs a command and collects its output; never throws.
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(cmd, args) {
  return new Promise((resolve) =>
    execFile(cmd, args, { timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    ),
  );
}

/**
 * The updater of this platform (ADR-0056): Deck's own on macOS (no Squirrel.Mac), electron-updater elsewhere, with the
 * AppImage put in place by one rename under its own name.
 * @returns {import("./updater.js").UpdaterLike}
 */
function makeUpdater() {
  if (process.platform === "darwin") {
    return new MacZipUpdater({
      currentVersion: app.getVersion(),
      arch: process.arch,
      bundle: macBundle(process.execPath),
      home: homedir(),
      cacheDir: join(app.getPath("userData"), "updates"),
      fs: /** @type {import("./mac-updater.js").Fs} */ (/** @type {unknown} */ (fsSync)),
      run,
      spawn: (cmd, args, opts) => spawn(cmd, args, opts),
      quit: () => app.quit(),
    });
  }
  const u = /** @type {any} */ (electronUpdater.autoUpdater);
  if (process.platform === "linux") {
    u.doInstall = (/** @type {{ isForceRunAfter: boolean }} */ options) =>
      installAppImage({
        appImage: process.env.APPIMAGE,
        downloaded: u.installerPath,
        run: options.isForceRunAfter,
        args: relaunchArgs(process.argv.slice(1)),
        env: process.env,
        fs: fsSync,
        spawn: (cmd, args, opts) => spawn(cmd, args, opts),
      });
  }
  return u;
}

/** How this install updates (ADR-0053): in place, a link to the download page, or not at all. */
function installMode() {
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
  // Schema names follow the system when the account has no language (ADR-0120): the agent sends these to the server.
  const env = { ...process.env, CORELINE_PLUGINS_DIR: pluginsDir(), CORELINE_ACCEPT_LANGUAGE: systemLanguages().join(",") };
  return { entry, execPath: process.execPath, execArgv: ["--no-warnings=ExperimentalWarning"], env };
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
      updater: makeUpdater,
      versions: { electron: process.versions.electron, deck: app.getVersion() },
    }).catch((error) => {
      console.error("coreline deck: update smoke failed", error);
      return 1;
    });
    app.exit(code);
  });
} else if (applySmokeDir) {
  // The full mandatory update of this installed Deck against a stub feed (ADR-0056); the updater quits and restarts.
  void app.whenReady().then(async () => {
    const code = await runApplySmoke({
      dir: applySmokeDir,
      current: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      mode: await installMode(),
      userData: app.getPath("userData"),
      updater: makeUpdater,
      log: (m) => console.warn(m),
    }).catch((error) => {
      console.error("coreline deck: apply smoke failed", error);
      return 1;
    });
    if (code >= 0) app.exit(code);
    else setTimeout(() => app.exit(1), 60_000).unref();
  });
} else if (!app.requestSingleInstanceLock()) {
  // Another Deck runs for this user: it opens its window (second-instance below), this one ends.
  app.exit(0);
} else {
  const keys = new KeyStore({ file: join(app.getPath("userData"), "api-key.bin"), safeStorage, warn: (m) => console.warn(m) });
  // The agent waits for the start's update check (ADR-0056); the smoke check has nothing to wait for.
  const launcher = new Launcher({
    configPath,
    keys,
    agent: agentOptions(),
    held: !smokeOut,
    // Provider sign-in happens in the system browser, never in a Deck window (ADR-0117).
    openUrl: (url) => {
      if (!/^https?:\/\//.test(url)) throw new Error("not a web address");
      return shell.openExternal(url);
    },
    hostName: hostname(),
  });
  const settingsFile = join(app.getPath("userData"), "settings.json");
  const autostart = new Autostart({ loginItems: app, name: t("app.title"), comment: t("app.comment") });
  /** This workstation, as the server knows it for update channels (ADR-0056). @type {{ id: string, name: string } | null} */
  let device = null;
  const updates = new Updates({
    current: app.getVersion(),
    mode: "off",
    platform: process.platform,
    arch: process.arch,
    session: () => (launcher.session ? { server: launcher.session.server, apiKey: launcher.session.apiKey, device } : null),
    updater: makeUpdater,
    log: (m) => console.warn(m),
  });
  // The Photoshop and Premiere panels, installed by Deck (ADR-0056).
  const panels = new Panels({
    platform: process.platform,
    env: process.env,
    pluginsDir: pluginsDir(),
    dataDir: app.getPath("userData"),
    fs: /** @type {import("./uxp-panels.js").Fs} */ (/** @type {unknown} */ (fsp)),
    run,
    log: (m) => console.warn(m),
  });
  // A launch of Photoshop or Premiere into a project that enables the Coreline plugin waits for its panel (ADR-0056):
  // the agent, which runs launches from this window and from the web alike, asks over the child channel, Deck installs
  // the panel (or answers at once when it is installed), and the agent starts the program when Deck answers or its
  // time limit passes. The tile shows "installing" meanwhile through the same panel state.
  launcher.agent.answer("panel", async (request) => {
    const key = request.app;
    if (!isUxpHost(key)) throw new Error(`${String(key)} has no Coreline panel`);
    // A development run leaves the artist's Creative Cloud alone; the tile says how to load the panel by hand.
    if (!app.isPackaged) return { status: "unsupported", version: null, message: null };
    return panels.forLaunch(key);
  });
  /** A downloaded update is being installed: Deck is on its way out. */
  let installing = false;
  /**
   * A version whose install did not start last time (Deck came back as the old version): it is not installed again by
   * itself during this run, so a broken install never turns into a restart loop. Retry and "Restart now" still try.
   * @type {string | null}
   */
  let failedInstall = null;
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
      panels: panels.state(),
    };
  };

  /**
   * Installs the panels a project's software needs (ADR-0056): Photoshop and Premiere, when installed here and the
   * project enables the Coreline plugin for them. Answers the list with each panel's state on its tile.
   * @param {any} result the agent's GET /software answer
   * @param {boolean} [retry] install again after a failure (the window does; the background pass at start does not)
   */
  const withPanels = (result, retry = true) => {
    if (!result?.ok || !Array.isArray(result.software)) return result;
    const state = panels.state();
    return {
      ...result,
      software: result.software.map((/** @type {any} */ p) => {
        const key = p.key;
        // A development run leaves the artist's Creative Cloud alone; the tile then says how to load the panel by hand.
        if (!app.isPackaged || !isUxpHost(key) || !p.installed?.length || !(p.plugins ?? []).some((/** @type {{ key: string }} */ x) => x.key === "coreline")) return p;
        // Once per start (and again after a failure); the start itself repairs what was installed before.
        const known = state[key]?.status;
        if ((!known && !panels.queue[key]) || (retry && known === "failed")) void panels.ensure(key);
        return { ...p, panel: state[key] ?? { status: "installing", version: null, message: null } };
      }),
    };
  };

  /**
   * After the start and after a sign-in: the software of each of the person's projects, the last one shown first, so
   * the panels every such project needs are installed before anyone launches (ADR-0056) and a launch rarely waits.
   * One project at a time (each is one agent call, read from the agent's cache of configurations after the first
   * time); it stops once both panels are being handled. A failed install is not retried here: the next launch or the
   * tile's Try again does that.
   */
  let panelsChecked = "";
  const panelsForProjects = async () => {
    const key = launcher.sessionKey();
    if (!app.isPackaged || !key || panelsChecked === key) return;
    panelsChecked = key;
    const listed = await launcher.projects();
    if (!listed.ok) {
      panelsChecked = "";
      return;
    }
    const last = (await readSettings(settingsFile)).lastProject?.[key];
    const ids = listed.projects.map((p) => p.id).filter((id) => Number.isInteger(id));
    const ordered = Number.isInteger(last) && ids.includes(/** @type {number} */ (last)) ? [/** @type {number} */ (last), ...ids.filter((id) => id !== last)] : ids;
    for (const id of ordered) {
      if (launcher.sessionKey() !== key) return;
      const state = panels.state();
      if (Object.keys(UXP_HOSTS).every((host) => isUxpHost(host) && (state[host] !== undefined || panels.queue[host] !== undefined))) return;
      withPanels(await launcher.software(id, false), false);
    }
  };

  /**
   * Installs a downloaded update when it interrupts nobody (ADR-0056): during the start, when required, or with no
   * program connected; otherwise the 15-second poll asks again, and a quit installs it anyway.
   */
  const maybeInstall = async () => {
    if (quitting || installing) return;
    const st = updates.state();
    if (st.status !== "ready") return;
    if (failedInstall && st.version === failedInstall) {
      // Work goes on with this version unless it is below the required one; the window says why.
      if (st.gate !== "open" && st.gate !== "blocked") updates.set({ gate: st.required ? "blocked" : "open" });
      if (!st.error) updates.set({ error: t("update.installFailed", { version: st.version }) });
      return;
    }
    const programs = st.gate !== "open" || st.required ? 0 : await launcher.programCount();
    if (!installNow({ gate: st.gate, required: st.required, programs }) || quitting || installing) return;
    installing = true;
    // A Deck that runs in the tray comes back in the tray; one with its window open comes back with it.
    const visible = Boolean(win && !win.isDestroyed() && win.isVisible());
    await writeSettings(settingsFile, { ...(await readSettings(settingsFile)), restartHidden: !visible }).catch(() => {});
    void quit(true);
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

  /** The last program list, and a counter so a slower read of type names never replaces a newer list. */
  /** @type {import("./programs.js").Program[] | null} */
  let programList = null;
  let programSends = 0;
  /**
   * Sends the program list with each task's type name in the account language (ADR-0120).
   * @param {import("./programs.js").Program[]} list
   */
  const sendPrograms = async (list) => {
    programList = list;
    const sent = ++programSends;
    const names = await launcher.typeNames(list.flatMap((p) => (p.task ? [p.task.type] : [])));
    if (sent !== programSends || !win || win.isDestroyed()) return;
    const named = list.map((p) => (p.task ? { ...p, task: { ...p.task, ...(names[p.task.type] ? { label: names[p.task.type] } : {}) } } : p));
    win.webContents.send("programs", { running: true, list: named });
  };

  /** Follows connected programs while the window is open and an agent runs. */
  const followPrograms = () => {
    feed?.close();
    feed = null;
    programList = null;
    if (!win || win.isDestroyed()) return;
    const next = launcher.programs(
      (list) => void sendPrograms(list),
      () => {
        if (feed === next) {
          feed = null;
          // A type-name read still in flight must not bring the list back.
          programList = null;
          programSends++;
        }
        if (win && !win.isDestroyed()) win.webContents.send("programs", { running: false, list: [] });
      },
      (project) => {
        if (win && !win.isDestroyed()) win.webContents.send("software-changed", { project });
      },
      // The schema or the account language changed: the type names are read again.
      () => {
        if (feed === next && programList) void sendPrograms(programList);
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
    const key = JSON.stringify([state.status, state.user?.name, state.task, update.status, update.version, update.required, update.gate]);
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
    if (update.gate === "updating" && update.version) items.push({ type: "separator" }, { label: t("tray.updating", { version: update.version }), enabled: false });
    else if (update.status === "ready" && update.version) items.push({ type: "separator" }, { label: t("tray.restartToUpdate", { version: update.version }), click: () => void quit(true, true) });
    else if (update.status === "available" && update.version && download) items.push({ type: "separator" }, { label: t("tray.updateAvailable", { version: update.version }), click: () => void shell.openExternal(download) });
    else if (update.required && download) items.push({ type: "separator" }, { label: t("tray.updateRequired"), click: () => void shell.openExternal(download) });
    items.push({ type: "separator" });
    if (state.signedIn) items.push({ label: t("tray.signOut"), click: () => void launcher.signOut() });
    items.push({ label: t("tray.quit"), click: () => void quit() });
    tray.setContextMenu(Menu.buildFromTemplate(items));
  };

  /** @param {boolean} [restart] start the downloaded update and Deck again afterwards */
  /**
   * @param {boolean} [restart] start Deck again (after an update)
   * @param {boolean} [showInstall] show the update through to the restart; by default when the window is open
   */
  const quit = async (restart = false, showInstall) => {
    if (quitting) return;
    quitting = true;
    updates.stop();
    feed?.close();
    const updating = restart && updates.state().status === "ready";
    const show = updating && (showInstall ?? Boolean(win && !win.isDestroyed() && win.isVisible()));
    if (show) {
      // The window stays on "Installing version …" until the installer takes over with its own progress window, and
      // Deck opens again when it is done: the person sees the update from start to end (the updater closes the window).
      updates.set({ gate: "updating" });
      openWindow();
    } else {
      closeWindow();
    }
    // The agent stops when its stdin closes; it is killed only if it has not exited within 5 s.
    await launcher.quit().catch(() => null);
    tray?.destroy();
    // A downloaded update installs when Deck quits (ADR-0053); the updater quits the app itself. If it could not start
    // the install, the old version starts again rather than leaving the workstation without Deck.
    const version = updates.state().version;
    if (updates.install(restart, !show)) {
      setTimeout(() => {
        try {
          const file = join(app.getPath("userData"), "settings.json");
          const current = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
          writeFileSync(file, JSON.stringify({ ...current, failedInstall: version }, null, 2));
        } catch {
          // The next start tries the install again.
        }
        if (restart) app.relaunch({ args: relaunchArgs(process.argv.slice(1)) });
        app.exit(0);
      }, 20_000).unref();
      return;
    }
    app.exit(0);
  };

  /** Reads this workstation's id once someone is signed in (the config folder exists from then on). */
  const ensureDevice = async () => {
    if (device || !launcher.session) return;
    let name;
    try {
      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      if (typeof cfg?.deviceName === "string") name = cfg.deviceName;
    } catch {
      // No config yet: the computer's name.
    }
    device = await loadDevice(dirname(configPath), name).catch(() => null);
  };

  launcher.on("change", () => {
    // The account language may have changed (ADR-0120): the tray is drawn again in it, the window redraws from state,
    // and the program rows read their type names again.
    if (followAccountLanguage(launcher.state().language)) {
      lastTray = "";
      if (win && !win.isDestroyed()) win.setTitle(t("app.title"));
      if (programList) void sendPrograms(programList);
    }
    updateTray();
    sendState();
    // A sign-in after the start checks at once; a newer version then installs while nothing is connected yet.
    if (!launcher.held) void ensureDevice().then(() => updates.sessionChanged());
    // The person's projects may need panels (ADR-0056); once per server and user in a run.
    if (!launcher.held && launcher.session) void panelsForProjects().catch(() => {});
  });
  updates.on("change", (/** @type {import("./updater.js").UpdateState} */ st) => {
    updateTray();
    sendState();
    if (st.status === "ready") void maybeInstall();
    // A requirement that was lifted while the start waited: work goes on.
    if (st.gate === "open" && launcher.held && !smokeOut) startWork();
  });
  panels.on("change", (state) => {
    if (win && !win.isDestroyed()) win.webContents.send("panels", state);
  });

  /** The start's update check is done: the agent starts, and the panels installed before are updated or repaired. */
  const startWork = () => {
    if (!launcher.held) return;
    launcher.release();
    if (!app.isPackaged) return;
    void panels.repairInstalled().catch((error) => console.warn("coreline deck: panel repair failed", error));
    void panelsForProjects().catch(() => {});
  };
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
  ipcMain.handle("providers", async (_event, server) => launcher.providers(server));
  ipcMain.handle("cancel-sign-in", async () => {
    launcher.cancelSignIn();
    return { ok: true };
  });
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
    return withPanels(await launcher.software(projectId, rescan === true));
  });
  // A panel that failed: try again; one Creative Cloud must install itself (no installer agent): open its package.
  ipcMain.handle("install-panel", async (_event, key) => {
    if (!isUxpHost(key)) return { ok: false, code: "invalid", message: "not a panel" };
    const package_ = panels.packages[key];
    if (panels.state()[key]?.status === "manual" && package_) {
      const error = await shell.openPath(package_);
      return error ? { ok: false, code: "internal", message: error } : { ok: true };
    }
    const state = await panels.ensure(key, { force: true });
    return { ok: state.status === "installed", state };
  });
  ipcMain.handle("retry-update", async () => {
    failedInstall = null;
    if (updates.state().status === "ready") void maybeInstall();
    else await updates.retry();
    return { ok: true };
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
    installing = true;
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
    // The second half of the apply smoke (ADR-0056): this is the restarted, new version.
    if (!smokeOut) {
      const done = await finishApplySmoke({ userData: app.getPath("userData"), version: app.getVersion(), execPath: process.execPath, argv: process.argv.slice(1) });
      if (done !== null) {
        app.exit(done);
        return;
      }
    }
    // Opened from the disk image or App Translocation: move to Applications and start from there (ADR-0056).
    if (!smokeOut && app.isPackaged && process.platform === "darwin" && macReadOnly(process.execPath)) {
      const moved = await relocate({ bundle: macBundle(process.execPath), home: homedir(), version: app.getVersion(), fs: /** @type {any} */ (fsSync), run, spawn: (cmd, args, opts) => spawn(cmd, args, opts) }).catch(
        (error) => {
          console.warn("coreline deck: could not move to Applications", error);
          return false;
        },
      );
      if (moved) {
        app.exit(0);
        return;
      }
    }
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
    // The agent's server connection and the active task, for the tray, and whether a waiting update can go in now.
    // Localhost calls, a few per minute.
    setInterval(() => {
      void launcher.poll();
      void maybeInstall();
    }, 15_000);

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

    // Start with the system is on by default for an installed Deck; a development run never registers itself. It is
    // registered again at every start, so a Deck that moved (to ~/Applications, ADR-0056) starts from where it is now.
    const settings = await readSettings(settingsFile);
    if (app.isPackaged && settings.autostart !== false) {
      await autostart.set(true).catch((error) => console.warn("coreline deck: could not turn on start with the system", error));
      if (settings.autostart === undefined) await writeSettings(settingsFile, { ...settings, autostart: true });
    }
    // Restarted after an update that ran while Deck sat in the tray: stay there. Came back after an install that did not
    // start: that version is not installed again by itself in this run.
    const restartHidden = settings.restartHidden === true;
    failedInstall = typeof settings.failedInstall === "string" && settings.failedInstall !== app.getVersion() ? settings.failedInstall : null;
    if (settings.restartHidden !== undefined || settings.failedInstall !== undefined) {
      await writeSettings(settingsFile, (({ restartHidden: _r, failedInstall: _f, ...rest }) => rest)(await readSettings(settingsFile)));
    }
    // Links from the download page start Deck (ADR-0053); the installer registers the scheme, this keeps it current.
    try {
      if (app.isPackaged && !app.isDefaultProtocolClient(DECK_SCHEME)) app.setAsDefaultProtocolClient(DECK_SCHEME);
    } catch (error) {
      console.warn("coreline deck: could not register coreline-deck links", error);
    }
    const mode = await installMode();
    updates.current = { ...updates.current, mode: mode.mode, reason: mode.reason };
    const atLogin = process.platform === "darwin" && /** @type {{ wasOpenedAtLogin?: boolean }} */ (app.getLoginItemSettings()).wasOpenedAtLogin === true;
    // The window opens at once and shows the update check while it runs (and the progress of an update).
    if (!openLink(pendingLink ?? findDeckLink(process.argv)) && !hidden && !atLogin && !restartHidden) openWindow();
    // Mandatory updates before work starts (ADR-0056): with a stored session, the start checks the server first and
    // installs a newer version (then restarts) before the agent starts and any program connects.
    await launcher.restored;
    await ensureDevice();
    const decision = await updates.startup();
    updates.start();
    if (decision === "install") await maybeInstall();
    if (updates.state().gate === "open") startWork();
    // "blocked": the window shows the error with Retry; retries go on, and a later download installs at once.
  });
}
