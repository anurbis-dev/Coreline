// Desktop window (ADR-0033). The renderer has no token: every server and agent call happens here, in launcher.js.

import { app, BrowserWindow, ipcMain, net, protocol } from "electron";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultConfigPath } from "./account.js";
import { Launcher } from "./launcher.js";

const uiRoot = fileURLToPath(new URL(".", import.meta.url));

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

/** @type {BrowserWindow | null} */
let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 640,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#f6f7f9",
    title: "Cuetrack",
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("coreline://desktop/")) event.preventDefault();
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => {
    win = null;
  });
  void win.loadURL("coreline://desktop/ui/index.html");
}

// One window per computer: a second copy would start and stop the same agent.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const launcher = new Launcher({ configPath: defaultConfigPath() });
  // The stored session loads while the window opens; every handler waits for it.
  const booted = launcher.boot().catch(() => {});

  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  // Closing the window quits the window only. The agent keeps running for the programs started from it; sign-out
  // stops it (ADR-0033).
  app.on("window-all-closed", () => app.quit());

  ipcMain.handle("state", async () => {
    await booted;
    return launcher.state();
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

  void app.whenReady().then(() => {
    serveUi();
    createWindow();
  });
}
