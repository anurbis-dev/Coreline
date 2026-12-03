// Bridge to Deck's main process (ADR-0033, ADR-0049). No token or key is exposed to the page.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("coreline", {
  state: () => ipcRenderer.invoke("state"),
  /** @param {{ server: string, login: string, password: string }} body */
  signIn: (body) => ipcRenderer.invoke("sign-in", body),
  signOut: () => ipcRenderer.invoke("sign-out"),
  /** @param {number} projectId */
  software: (projectId) => ipcRenderer.invoke("software", projectId),
  /** @param {{ app: string, project: number, version?: string }} body */
  launch: (body) => ipcRenderer.invoke("launch", body),
  projects: () => ipcRenderer.invoke("projects"),
  settings: () => ipcRenderer.invoke("settings"),
  /** @param {boolean} on */
  setAutostart: (on) => ipcRenderer.invoke("set-autostart", on),
  /** Starts following connected programs; the list arrives through onPrograms. */
  followPrograms: () => ipcRenderer.invoke("programs"),
  /** @param {(state: unknown) => void} listener */
  onState: (listener) => {
    ipcRenderer.on("state", (_event, state) => listener(state));
  },
  /** @param {(update: unknown) => void} listener */
  onPrograms: (listener) => {
    ipcRenderer.on("programs", (_event, update) => listener(update));
  },
});
