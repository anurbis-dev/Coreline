import { client, discover } from "../common/client.js";
import {
  Selection,
  handIn,
  listTasks,
  openTask,
  publish,
  saveVersion,
  statusChoices,
  useTask,
} from "../common/actions.js";

// Premiere UXP (premierepro), not CEP and not ExtendScript.
// Project.open, Project.getActiveProject, project.path, project.save, and
// project.saveAs have been on the UXP surface since Premiere 25.6.
function premiere() {
  const req = typeof require === "function" ? require : globalThis.require;
  if (typeof req !== "function") throw new Error("Premiere UXP require() is not available");
  return req("premierepro");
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

async function currentPath() {
  const project = await activeProject();
  if (!project) return null;
  return projectPath(project);
}

async function openFile(path) {
  const opened = await premiere().Project.open(path);
  if (opened === false || opened === null) throw new Error("Premiere did not open the project");
}

async function save() {
  const project = await activeProject();
  if (!project) throw new Error("No Premiere project is open");
  const saved = await project.save();
  if (saved === false) throw new Error("Premiere did not save the project");
}

async function saveAs(path) {
  const project = await activeProject();
  if (!project) throw new Error("No Premiere project is open");
  const saved = await project.saveAs(path);
  if (saved === false) throw new Error("Premiere did not save the project");
}

// actions.js may read these camelCase names or the Python Host names.
const host = {
  appKey: "premiere",
  app_key: "premiere",
  ext: "prproj",
  workTemplate: "shot_work",
  work_template: "shot_work",
  publishTemplate: "shot_publish",
  publish_template: "shot_publish",
  currentPath,
  current_path: currentPath,
  openFile,
  open_file: openFile,
  save,
  saveAs,
  save_as: saveAs,
};

const tasksBody = document.getElementById("tasks");
const statusSelect = document.getElementById("status");
const descriptionInput = document.getElementById("description");
const message = document.getElementById("message");

let agent = null;
let tasks = [];
let picked = -1;
let statusType = "";

function show(result) {
  const text = result && typeof result === "object" && "message" in result ? result.message : String(result ?? "");
  message.textContent = text || "";
  if (result && typeof result === "object" && "ok" in result) message.dataset.ok = result.ok ? "true" : "false";
  else delete message.dataset.ok;
}

function cell(value) {
  if (value == null || value === "") return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function makeSelection() {
  if (typeof Selection !== "function") return Selection;
  try {
    return new Selection();
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return Selection();
  }
}

const selection = makeSelection();

async function connect() {
  if (agent) return agent;
  const found = await discover();
  agent = await openClient(found);
  return agent;
}

async function openClient(found) {
  if (typeof client !== "function") return client;
  const attempts = [() => new client(found), () => client(found), () => new client(), () => client()];
  let last;
  for (const attempt of attempts) {
    try {
      const made = await attempt();
      if (made && typeof made.view === "function") return made;
    } catch (err) {
      last = err;
      if (!(err instanceof TypeError)) throw err;
    }
  }
  throw last || new Error("integrations/common/client.js has no client.view");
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
      void run(() => selectTask(index));
    });
    tasksBody.append(row);
  });
}

function fillStatuses(statuses) {
  statusSelect.replaceChildren();
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "Pick a status";
  statusSelect.append(blank);
  for (const status of statuses || []) {
    if (!status || status.key == null) continue;
    const option = document.createElement("option");
    option.value = String(status.key);
    option.textContent = status.label == null || status.label === "" ? String(status.key) : String(status.label);
    statusSelect.append(option);
  }
}

async function loadStatuses(entityType) {
  if (!entityType || entityType === statusType) return;
  const result = await statusChoices(await connect(), entityType);
  if (!result.ok) {
    fillStatuses([]);
    show(result);
    return;
  }
  statusType = entityType;
  fillStatuses(result.statuses);
}

async function selectTask(index) {
  picked = index;
  renderTasks();
  const task = tasks[index];
  if (task) await loadStatuses(task.type);
}

async function loadTasks() {
  const result = await listTasks(await connect());
  tasks = result.tasks || [];
  if (picked >= tasks.length) picked = -1;
  renderTasks();
  show(result);
  if (picked >= 0) await loadStatuses(tasks[picked].type);
}

async function onUse() {
  const task = tasks[picked];
  if (!task) {
    show({ ok: false, message: "Select a task" });
    return;
  }
  const result = await useTask(await connect(), selection, task.type, task.id);
  show(result);
  if (result.ok) await loadStatuses(task.type);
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
  const result = await handIn(await connect(), selection, statusSelect.value);
  show(result);
  if (result.ok) await loadTasks();
}

async function run(fn) {
  try {
    await fn();
  } catch (err) {
    show({ ok: false, message: err && err.message ? err.message : String(err) });
  }
}

document.getElementById("use").addEventListener("click", () => void run(onUse));
document.getElementById("open").addEventListener("click", () => void run(onOpen));
document.getElementById("save-version").addEventListener("click", () => void run(onSaveVersion));
document.getElementById("publish").addEventListener("click", () => void run(onPublish));
document.getElementById("hand-in").addEventListener("click", () => void run(onHandIn));

void run(loadTasks);
