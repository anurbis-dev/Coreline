// Desktop window (ADR-0031). The renderer has no token: every server and agent call happens here.

import { app, BrowserWindow, ipcMain, net, protocol } from "electron";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const uiRoot = fileURLToPath(new URL(".", import.meta.url));

// A standard scheme gives the window one origin, so its modules and the CSP agree.
// file:// would treat every file as a different origin and the page would stay blank.
protocol.registerSchemesAsPrivileged([{ scheme: "cuetrack", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);
import { ApiError, defaultConfigPath, forgetSession, myProjects, openSession, readConfig, whoami, writeConfig, writeSession } from "./account.js";
import { agentCall, agentEntry, probeAgent, startAgent, stopAgent } from "./agent-process.js";

const configPath = defaultConfigPath();

/**
 * @typedef {{ server: string, apiKey: string, apiKeyId: number | null, user: { id: number, login: string, name: string } }} Session
 * @typedef {{ child: import("node:child_process").ChildProcess | null, port: number, token: string, base: string }} Running
 */

/** @type {Session | null} */
let session = null;
/** @type {Running | null} */
let running = null;

/**
 * @param {unknown} error
 * @returns {{ ok: false, code: string, message: string }}
 */
function failure(error) {
  if (error instanceof ApiError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
}

function viewState() {
  return { ok: true, signedIn: session !== null, server: session?.server ?? "", user: session?.user ?? null };
}

async function stopRunning() {
  const child = running?.child ?? null;
  running = null;
  await stopAgent(child);
}

/**
 * Makes sure the config has a port, then starts the agent or reuses one already listening with this token.
 * @param {boolean} forceRestart
 */
async function ensureAgent(forceRestart) {
  if (!session) throw new ApiError(401, "unauthorized", "not signed in");
  let cfg = await readConfig(configPath);
  if (!cfg?.server || !cfg.apiKey) throw new ApiError(401, "unauthorized", "not signed in");
  if (!Number.isInteger(cfg.port)) {
    cfg = { ...cfg, port: 7801 };
    await writeConfig(configPath, cfg);
  }
  const port = /** @type {number} */ (cfg.port);
  const token = typeof cfg.localToken === "string" ? cfg.localToken : "";
  if (!forceRestart && running) return running;
  if (!forceRestart && token && (await probeAgent(port, token))) {
    running = { child: null, port, token, base: `http://127.0.0.1:${port}` };
    return running;
  }
  await stopRunning();
  const started = await startAgent({ configPath, entry: agentEntry });
  running = { child: started.child, port: started.port, token: started.token, base: started.base };
  return running;
}

async function boot() {
  const cfg = await readConfig(configPath);
  if (!cfg?.server || typeof cfg.apiKey !== "string" || !cfg.user) return;
  try {
    const me = await whoami(cfg.server, cfg.apiKey);
    session = {
      server: cfg.server,
      apiKey: cfg.apiKey,
      apiKeyId: Number.isInteger(cfg.apiKeyId) ? cfg.apiKeyId : null,
      user: { id: me.user.id, login: me.user.login, name: me.user.name },
    };
    await ensureAgent(false);
  } catch {
    session = null;
  }
}

/** @type {Record<string, string>} */
const uiTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function serveUi() {
  protocol.handle("cuetrack", async (request) => {
    const url = new URL(request.url);
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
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

function createWindow() {
  const win = new BrowserWindow({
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
    if (!url.startsWith("cuetrack://desktop/")) event.preventDefault();
  });
  win.once("ready-to-show", () => win.show());
  void win.loadURL("cuetrack://desktop/ui/index.html");
}

ipcMain.handle("state", () => viewState());

ipcMain.handle("sign-in", async (_event, body) => {
  if (!body || typeof body.server !== "string" || typeof body.login !== "string" || typeof body.password !== "string") {
    return { ok: false, code: "invalid", message: "server, login, and password are required" };
  }
  try {
    const previous = await readConfig(configPath);
    const opened = await openSession(body.server, body.login, body.password, previous);
    session = opened;
    await writeSession(configPath, opened);
    await ensureAgent(true);
    return viewState();
  } catch (error) {
    return failure(error);
  }
});

ipcMain.handle("sign-out", async () => {
  try {
    await stopRunning();
    await forgetSession(configPath);
    session = null;
    return viewState();
  } catch (error) {
    session = null;
    return failure(error);
  }
});

ipcMain.handle("projects", async () => {
  if (!session) return { ok: false, code: "unauthorized", message: "not signed in" };
  try {
    return { ok: true, projects: await myProjects(session.server, session.apiKey) };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) session = null;
    return failure(error);
  }
});

ipcMain.handle("software", async (_event, projectId) => {
  if (!session) return { ok: false, code: "unauthorized", message: "not signed in" };
  if (!Number.isInteger(projectId)) return { ok: false, code: "invalid", message: "project is required" };
  try {
    const agent = await ensureAgent(false);
    const data = /** @type {Record<string, unknown>} */ (await agentCall(agent.base, agent.token, "GET", `/software?project=${projectId}`));
    return { ok: true, ...data };
  } catch (error) {
    return failure(error);
  }
});

ipcMain.handle("launch", async (_event, body) => {
  if (!session) return { ok: false, code: "unauthorized", message: "not signed in" };
  if (!body || typeof body.app !== "string" || !Number.isInteger(body.project)) {
    return { ok: false, code: "invalid", message: "app and project are required" };
  }
  try {
    const agent = await ensureAgent(false);
    /** @type {{ app: string, project: number, version?: string }} */
    const payload = { app: body.app, project: body.project };
    if (typeof body.version === "string" && body.version) payload.version = body.version;
    const data = /** @type {Record<string, unknown>} */ (await agentCall(agent.base, agent.token, "POST", "/launch", payload));
    return { ok: true, ...data };
  } catch (error) {
    return failure(error);
  }
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void stopRunning().finally(() => app.quit());
});

void app.whenReady().then(async () => {
  serveUi();
  await boot();
  createWindow();
});
