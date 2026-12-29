import { AgentClient, discover, Presence } from "./client.js";
import {
  LINK_TYPES,
  PUBLISH_TEMPLATE,
  Selection,
  WORK_TEMPLATE,
  activeTask,
  chooseLanguage,
  corelineState,
  handIn,
  listTasks,
  openTask,
  publish,
  saveVersion,
  useTask,
} from "./actions.js";
import { localize, text } from "./strings.js";

// Premiere UXP (premierepro), not CEP and not ExtendScript.
// Project.open, Project.getActiveProject, project.path, project.save, and
// project.saveAs have been on the UXP surface since Premiere 25.6.
function uxpRequire(name) {
  const req = typeof require === "function" ? require : globalThis.require;
  if (typeof req !== "function") throw new Error(text("error.api_missing", { what: "require()", app: "Premiere UXP" }));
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

function premiere() {
  return uxpRequire("premierepro");
}

async function activeProject() {
  const project = await premiere().Project.getActiveProject();
  return project || null;
}

async function projectPath(project) {
  const value = project.path;
  const path = value && typeof value.then === "function" ? await value : value;
  return path ? String(path) : null;
}

function fileUrl(filePath) {
  const slash = String(filePath).replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(slash)) return `file:/${slash}`;
  if (slash.startsWith("/")) return `file:${slash}`;
  return slash;
}

const host = {
  appKey: "premiere",
  ext: "prproj",
  workTemplate: WORK_TEMPLATE,
  publishTemplate: PUBLISH_TEMPLATE,
  linkTypes: LINK_TYPES,
  defaultLink: "shot",
  async currentPath() {
    const project = await activeProject();
    if (!project) return null;
    return projectPath(project);
  },
  hasUnsavedChanges() {
    // Project.open opens another project next to the ones already open; it discards nothing.
    return false;
  },
  async fileExists(path) {
    const fs = uxpRequire("uxp").storage.localFileSystem;
    for (const url of [path, fileUrl(path)]) {
      try {
        await fs.getEntryWithUrl(url);
        return true;
      } catch {
        // Not there, or not this URL shape.
      }
    }
    return false;
  },
  async openFile(path) {
    const opened = await premiere().Project.open(path);
    if (opened === false || opened === null) throw new Error(text("error.open_failed", { app: "Premiere" }));
  },
  async save() {
    const project = await activeProject();
    if (!project || !(await projectPath(project))) return;
    const saved = await project.save();
    if (saved === false) throw new Error(text("error.save_failed", { app: "Premiere" }));
  },
  async saveAs(path) {
    const project = await activeProject();
    if (!project) throw new Error(text("error.nothing_open", { app: "Premiere" }));
    const saved = await project.saveAs(path);
    if (saved === false) throw new Error(text("error.save_failed", { app: "Premiere" }));
  },
};

const activeEl = document.getElementById("active");
const tasksBody = document.getElementById("tasks");
const statusSelect = document.getElementById("status");
const descriptionInput = document.getElementById("description");
const message = document.getElementById("message");
// Disabled until there is an active task.
const actionEls = ["open", "save-version", "publish", "status", "hand-in"].map((id) => document.getElementById(id));
const noticeEl = document.getElementById("notice");
// Hidden while Coreline is switched off for the project at hand: the buttons, and the labels around the inputs.
const offBlocks = ["open", "save-version", "publish", "hand-in"].map((id) => document.getElementById(id)).concat([descriptionInput.parentElement, statusSelect.parentElement]);

// This Premiere in Coreline Deck's connected programs (ADR-0047), with the task the panel acts on. UXP has no
// reliable unload hook: when Premiere quits, the agent drops the entry after three missed heartbeats.
let presence = null;
const selection = new Selection({ onChange: (task) => presence?.setTask(task) });
let agent = null;
let tasks = [];
let picked = -1;
let statusField = null;
let noAgentFile = false;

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

function show(result) {
  const shown = result && typeof result === "object" && "message" in result ? result.message : String(result ?? "");
  message.textContent = shown || "";
  if (result && typeof result === "object" && "ok" in result) message.dataset.ok = result.ok ? "true" : "false";
  else delete message.dataset.ok;
}

function cell(value) {
  if (value == null || value === "") return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

async function connect() {
  if (agent) return agent;
  const found = await discover();
  agent = new AgentClient(found);
  // UXP has no process environment: an empty token means agent.json could not be read.
  noAgentFile = !found.token;
  return agent;
}

function renderTasks() {
  tasksBody.replaceChildren();
  tasks.forEach((task, index) => {
    const row = document.createElement("tr");
    row.setAttribute("aria-selected", index === picked ? "true" : "false");
    for (const key of ["name", "status", "due"]) {
      const td = document.createElement("td");
      td.textContent = cell(task[key]);
      row.append(td);
    }
    row.addEventListener("click", () => {
      picked = index;
      renderTasks();
    });
    tasksBody.append(row);
  });
}

function fillStatuses(statuses) {
  statusSelect.replaceChildren();
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = text("status.pick");
  statusSelect.append(blank);
  for (const status of statuses || []) {
    if (!status || status.key == null) continue;
    const option = document.createElement("option");
    option.value = String(status.key);
    option.textContent = status.label == null || status.label === "" ? String(status.key) : String(status.label);
    statusSelect.append(option);
  }
}

/** Resolve the task the actions use, show it, load its statuses, and enable the actions. */
async function showActive() {
  const result = await activeTask(await connect(), selection);
  activeEl.textContent = result.message || "";
  statusField = result.field;
  fillStatuses(result.statuses);
  for (const el of actionEls) el.disabled = !result.task;
  if (result.statusMessage) show({ ok: false, message: result.statusMessage });
  showCoreline(await corelineState(await connect(), host.appKey, result.task));
}

async function loadTasks() {
  const result = await listTasks(await connect());
  tasks = result.tasks || [];
  if (picked >= tasks.length) picked = -1;
  renderTasks();
  show(noAgentFile ? { ok: false, message: `${text("error.agent_file")}\n${result.message}` } : result);
}

/** Discover the agent again (it may have started since), then reload the task list and the active task. */
async function refresh() {
  agent = null;
  // The account's language, else the host's (ADR-0121); the panel is drawn again in it.
  await chooseLanguage(await connect(), hostLocale());
  localize(document);
  await loadTasks();
  await showActive();
}

async function onUse() {
  if (!tasks.length) {
    // Nothing listed yet (the agent was not reachable): load instead.
    await refresh();
    return;
  }
  const task = tasks[picked];
  if (!task) {
    show({ ok: false, message: text("task.pick_row") });
    return;
  }
  const result = await useTask(await connect(), selection, task.type, task.id);
  show(result);
  if (result.ok) await showActive();
}

async function onOpen() {
  show(await openTask(await connect(), host, selection));
}

async function onSaveVersion() {
  show(await saveVersion(await connect(), host, selection));
}

async function onPublish() {
  const description = descriptionInput.value.trim();
  show(await publish(await connect(), host, selection, description || undefined));
}

async function onHandIn() {
  const result = await handIn(await connect(), selection, statusField, statusSelect.value);
  show(result);
  if (result.ok) {
    await loadTasks();
    show(result);
  }
}

async function run(fn) {
  try {
    await fn();
  } catch (err) {
    show({ ok: false, message: err && err.message ? err.message : String(err) });
  }
}

document.getElementById("refresh").addEventListener("click", () => void run(refresh));
document.getElementById("use").addEventListener("click", () => void run(onUse));
document.getElementById("open").addEventListener("click", () => void run(onOpen));
document.getElementById("save-version").addEventListener("click", () => void run(onSaveVersion));
document.getElementById("publish").addEventListener("click", () => void run(onPublish));
document.getElementById("hand-in").addEventListener("click", () => void run(onHandIn));

localize(document);
for (const el of actionEls) el.disabled = true;
presence = new Presence({ program: "premiere", version: hostVersion() }).start();
void run(refresh);
