import { AgentClient, discover, Presence } from "./client.js";
import { Selection, activeTask, chooseLanguage, corelineState, handIn, listTasks, openTask, publish, saveVersion, useTask, LINK_TYPES, PUBLISH_TEMPLATE, WORK_TEMPLATE } from "./actions.js";
import { localize, text } from "./strings.js";

const activeEl = document.getElementById("active");
const tasksEl = document.getElementById("tasks");
const statusEl = document.getElementById("status");
const descriptionEl = document.getElementById("description");
const messageEl = document.getElementById("message");
// Disabled until there is an active task.
const actionEls = ["open", "save", "publish", "status", "handin"].map((id) => document.getElementById(id));
const noticeEl = document.getElementById("notice");
// Hidden while Coreline is switched off for the project at hand.
const offBlocks = [...actionEls, descriptionEl];

// This Photoshop in Coreline Deck's connected programs (ADR-0047), with the task the panel acts on. UXP has no
// reliable unload hook: when Photoshop quits, the agent drops the entry after three missed heartbeats.
let presence = null;
const selection = new Selection({ onChange: (task) => presence?.setTask(task) });
let client = null;
let listed = [];
let statusField = null;

/**
 * UXP panels are installed for every project (ADR-0056): when the project at hand switches Coreline off in its
 * project configuration, the panel says so instead of offering the task actions. The task list and Use stay, so a
 * task of another project can be picked.
 */
function showCoreline(state) {
  noticeEl.textContent = state.message || "";
  noticeEl.style.display = state.off ? "" : "none";
  for (const el of offBlocks) el.style.display = state.off ? "none" : "";
}

function show(message) {
  messageEl.textContent = message == null ? "" : String(message);
}

function uxpRequire(name) {
  const req = globalThis.require;
  if (typeof req !== "function") {
    throw new Error(text("error.api_missing", { what: "require()", app: "Photoshop UXP" }));
  }
  return req(name);
}

/** The host's interface language from UXP ("ru_RU"), or null (ADR-0121). */
function hostLocale() {
  try {
    return uxpRequire("uxp").host.uiLocale || null;
  } catch {
    return null;
  }
}

/** The host's version from UXP, or null. */
function hostVersion() {
  try {
    return uxpRequire("uxp").host.version;
  } catch {
    return null;
  }
}

function activeDocument(app) {
  try {
    return app.activeDocument || null;
  } catch {
    return null;
  }
}

function fileUrl(filePath) {
  if (/^file:/i.test(filePath)) return filePath;
  const slash = String(filePath).replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(slash)) return `file:/${slash}`;
  if (slash.startsWith("/")) return `file:${slash}`;
  return slash;
}

async function existingEntry(filePath) {
  const fs = uxpRequire("uxp").storage.localFileSystem;
  try {
    return await fs.getEntryWithUrl(filePath);
  } catch {
    return fs.getEntryWithUrl(fileUrl(filePath));
  }
}

async function newEntry(filePath) {
  const fs = uxpRequire("uxp").storage.localFileSystem;
  // overwrite: false. actions.saveVersion already refused an existing path; this is the second guard.
  try {
    return await fs.createEntryWithUrl(fileUrl(filePath), { overwrite: false });
  } catch {
    return fs.createEntryWithUrl(filePath, { overwrite: false });
  }
}

async function modal(commandName, fn) {
  const { core } = uxpRequire("photoshop");
  return core.executeAsModal(fn, { commandName });
}

// saveAs is the UXP format object. PSD uses document.saveAs.psd, not a path string.
const host = {
  appKey: "photoshop",
  ext: "psd",
  workTemplate: WORK_TEMPLATE,
  publishTemplate: PUBLISH_TEMPLATE,
  linkTypes: LINK_TYPES,
  defaultLink: "shot",
  currentPath() {
    const { app } = uxpRequire("photoshop");
    const document = activeDocument(app);
    if (!document || !document.path) return null;
    return String(document.path);
  },
  hasUnsavedChanges() {
    // app.open adds a document next to the open ones and discards nothing.
    return false;
  },
  async fileExists(filePath) {
    try {
      await existingEntry(filePath);
      return true;
    } catch {
      return false;
    }
  },
  async openFile(filePath) {
    const { app } = uxpRequire("photoshop");
    const entry = await existingEntry(filePath);
    await modal(text("button.open"), async () => {
      await app.open(entry);
    });
  },
  async save() {
    const { app } = uxpRequire("photoshop");
    const document = activeDocument(app);
    if (!document || !document.path) return;
    await modal(text("button.publish"), async () => {
      if (typeof document.save !== "function") {
        throw new Error(text("error.api_missing", { what: "document.save", app: "Photoshop" }));
      }
      await document.save();
    });
  },
  async saveAs(filePath) {
    const { app } = uxpRequire("photoshop");
    const entry = await newEntry(filePath);
    await modal(text("button.save_version"), async () => {
      const document = activeDocument(app);
      if (!document) throw new Error(text("error.nothing_open", { app: "Photoshop" }));
      const saveAs = document.saveAs;
      if (!saveAs || typeof saveAs.psd !== "function") {
        throw new Error(text("error.api_missing", { what: "document.saveAs.psd", app: "Photoshop" }));
      }
      await saveAs.psd(entry);
    });
  },
};

function selectedTask() {
  const option = tasksEl.selectedOptions && tasksEl.selectedOptions[0];
  if (!option) return null;
  const id = Number(option.getAttribute("data-id"));
  return { type: option.getAttribute("data-type"), id };
}

function fillTasks(tasks) {
  listed = tasks || [];
  tasksEl.replaceChildren();
  for (const task of listed) {
    const option = document.createElement("option");
    option.setAttribute("data-type", task.type == null ? "" : String(task.type));
    option.setAttribute("data-id", task.id == null ? "" : String(task.id));
    option.textContent = `${task.name ?? ""}  ${task.status ?? ""}  ${task.due ?? ""}`;
    tasksEl.append(option);
  }
}

/** Resolve the task the actions use, show it, load its statuses, and enable the actions. */
async function showActive() {
  const result = await activeTask(client, selection);
  activeEl.textContent = result.message || "";
  statusField = result.field;
  statusEl.replaceChildren();
  for (const status of result.statuses || []) {
    if (!status || status.key == null) continue;
    const option = document.createElement("option");
    option.value = status.key;
    option.textContent = status.label || status.key;
    statusEl.append(option);
  }
  for (const el of actionEls) el.disabled = !result.task;
  if (result.statusMessage) show(result.statusMessage);
  showCoreline(await corelineState(client, host.appKey, result.task));
  return result;
}

async function reloadTasks() {
  const result = await listTasks(client);
  fillTasks(result.tasks);
  return result;
}

async function run(fn) {
  try {
    const result = await fn();
    show(result && result.message);
    return result;
  } catch (error) {
    show(error && error.message ? error.message : error);
    return null;
  }
}

/** Discover the agent again (it may have started since), then reload the task list and the active task. */
async function refresh() {
  const found = await discover();
  client = new AgentClient({ url: found.url, token: found.token });
  // The account's language, else the host's (ADR-0121); the panel is drawn again in it.
  await chooseLanguage(client, hostLocale());
  localize(document);
  const result = await reloadTasks();
  const active = await showActive();
  const lines = [result.message];
  // UXP has no process environment: an empty token means agent.json could not be read.
  if (!found.token) lines.unshift(text("error.agent_file"));
  if (active.statusMessage) lines.push(active.statusMessage);
  return { ...result, message: lines.filter(Boolean).join("\n") };
}

document.getElementById("refresh").addEventListener("click", () => run(refresh));

document.getElementById("use").addEventListener("click", () => run(async () => {
  // Nothing listed yet (the agent was not reachable): load instead.
  if (!listed.length) return refresh();
  const task = selectedTask();
  if (!task || !task.type || !Number.isInteger(task.id)) {
    return { message: text("task.pick_row") };
  }
  const result = await useTask(client, selection, task.type, task.id);
  if (result.ok) await showActive();
  return result;
}));

document.getElementById("open").addEventListener("click", () => run(() => openTask(client, host, selection)));

document.getElementById("save").addEventListener("click", () => run(() => saveVersion(client, host, selection)));

document.getElementById("publish").addEventListener("click", () => run(() => {
  const description = descriptionEl.value.trim();
  return publish(client, host, selection, description || undefined);
}));

document.getElementById("handin").addEventListener("click", () => run(async () => {
  const result = await handIn(client, selection, statusField, statusEl.value);
  if (result.ok) await reloadTasks();
  return result;
}));

localize(document);
for (const el of actionEls) el.disabled = true;
presence = new Presence({ program: "photoshop", version: hostVersion() }).start();

run(refresh);
