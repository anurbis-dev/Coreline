// Bridge to Deck's main process (ADR-0033, ADR-0049). No token or key is exposed to the page.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("coreline", {
  state: () => ipcRenderer.invoke("state"),
  /** @param {{ server: string, login?: string, password?: string, code?: string, local?: boolean, provider?: string }} body */
  signIn: (body) => ipcRenderer.invoke("sign-in", body),
  /** The login the server offers for local sign-in to this machine (ADR-0029), or null. @param {string} server */
  localLogin: (server) => ipcRenderer.invoke("local-login", server),
  /** The server's identity providers for "Sign in with …" (ADR-0117). @param {string} server */
  providers: (server) => ipcRenderer.invoke("providers", server),
  /** Stops a provider sign-in that is waiting for the browser (ADR-0117). */
  cancelSignIn: () => ipcRenderer.invoke("cancel-sign-in"),
  signOut: () => ipcRenderer.invoke("sign-out"),
  /** @param {number} projectId @param {boolean} [rescan] */
  software: (projectId, rescan) => ipcRenderer.invoke("software", projectId, rescan === true),
  /** @param {number} projectId */
  chooseProject: (projectId) => ipcRenderer.invoke("choose-project", projectId),
  /** @param {{ app: string, project: number, version?: string }} body */
  launch: (body) => ipcRenderer.invoke("launch", body),
  projects: () => ipcRenderer.invoke("projects"),
  settings: () => ipcRenderer.invoke("settings"),
  /** @param {boolean} on */
  setAutostart: (on) => ipcRenderer.invoke("set-autostart", on),
  /** Starts following connected programs; the list arrives through onPrograms. */
  followPrograms: () => ipcRenderer.invoke("programs"),
  /** Quits, installs the downloaded update, and starts Deck again (ADR-0053). */
  installUpdate: () => ipcRenderer.invoke("install-update"),
  /** Opens the server's My account page in the browser, to set a new password (ADR-0054). @param {string} server */
  openAccount: (server) => ipcRenderer.invoke("open-account", server),
  /** Opens the server's download page in the browser. */
  openDownload: () => ipcRenderer.invoke("open-download"),
  /** Checks for the update again now, after a failure (ADR-0056). */
  retryUpdate: () => ipcRenderer.invoke("retry-update"),
  /** Installs a Photoshop or Premiere panel again, or opens its package for Creative Cloud (ADR-0056). @param {string} key */
  installPanel: (key) => ipcRenderer.invoke("install-panel", key),
  /** @param {(state: unknown) => void} listener */
  onState: (listener) => {
    ipcRenderer.on("state", (_event, state) => listener(state));
  },
  /** @param {(change: unknown) => void} listener */
  onSoftwareChanged: (listener) => {
    ipcRenderer.on("software-changed", (_event, change) => listener(change));
  },
  /** @param {(state: unknown) => void} listener */
  onPanels: (listener) => {
    ipcRenderer.on("panels", (_event, state) => listener(state));
  },
  /** @param {(update: unknown) => void} listener */
  onPrograms: (listener) => {
    ipcRenderer.on("programs", (_event, update) => listener(update));
  },
});
