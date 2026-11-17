// Bridge to the main process (ADR-0031). No token is exposed to the page.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cuetrack", {
  state: () => ipcRenderer.invoke("state"),
  /** @param {{ server: string, login: string, password: string }} body */
  signIn: (body) => ipcRenderer.invoke("sign-in", body),
  signOut: () => ipcRenderer.invoke("sign-out"),
  /** @param {number} projectId */
  software: (projectId) => ipcRenderer.invoke("software", projectId),
  /** @param {{ app: string, project: number, version?: string }} body */
  launch: (body) => ipcRenderer.invoke("launch", body),
  projects: () => ipcRenderer.invoke("projects"),
});
