import { AgentClient, discover } from "./client.js";
import { Selection, handIn, listTasks, openTask, publish, saveVersion, statusChoices, useTask } from "./actions.js";

const tasksEl = document.getElementById("tasks");
const statusEl = document.getElementById("status");
const descriptionEl = document.getElementById("description");
const messageEl = document.getElementById("message");

const selection = new Selection();
let client = null;
let listed = [];

function show(text) {
  messageEl.textContent = text == null ? "" : String(text);
}

function uxpRequire(name) {
  const req = globalThis.require;
  if (typeof req !== "function") {
    throw new Error("Photoshop UXP require() is not available");
  }
  return req(name);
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

async function fileEntry(filePath, create) {
  const fs = uxpRequire("uxp").storage.localFileSystem;
  const url = fileUrl(filePath);
  if (!create) {
    try {
      return await fs.getEntryWithUrl(filePath);
    } catch {
      return fs.getEntryWithUrl(url);
    }
  }
  try {
    return await fs.createEntryWithUrl(url, { overwrite: true });
  } catch {
    return fs.createEntryWithUrl(filePath, { overwrite: true });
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
  workTemplate: "shot_work",
  publishTemplate: "shot_publish",
  currentPath() {
    const { app } = uxpRequire("photoshop");
    const document = activeDocument(app);
    if (!document || !document.path) return null;
    return String(document.path);
  },
  async openFile(filePath) {
    const { app } = uxpRequire("photoshop");
    const entry = await fileEntry(filePath, false);
    await modal("Cuetrack Open", async () => {
      await app.open(entry);
    });
  },
  async save() {
    const { app } = uxpRequire("photoshop");
    const document = activeDocument(app);
    if (!document || !document.path) return;
    await modal("Cuetrack Save", async () => {
      if (typeof document.save !== "function") {
        throw new Error("document.save is not available");
      }
      await document.save();
    });
  },
  async saveAs(filePath) {
    const { app } = uxpRequire("photoshop");
    const entry = await fileEntry(filePath, true);
    await modal("Cuetrack Save Version", async () => {
      const document = activeDocument(app);
      const saveAs = document && document.saveAs;
      if (!saveAs || typeof saveAs.psd !== "function") {
        throw new Error("document.saveAs.psd is not available");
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

async function fillStatuses(entityType) {
  statusEl.replaceChildren();
  if (!entityType) return;
  const result = await statusChoices(client, entityType);
  for (const status of result.statuses || []) {
    const option = document.createElement("option");
    option.value = status.key;
    option.textContent = status.label || status.key;
    statusEl.append(option);
  }
  if (!result.ok && result.message) show(result.message);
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

document.getElementById("use").addEventListener("click", () => run(async () => {
  const task = selectedTask();
  if (!task || !task.type || !Number.isInteger(task.id)) {
    return { message: "No task selected" };
  }
  const result = await useTask(client, selection, task.type, task.id);
  if (result.ok) await fillStatuses(task.type);
  return result;
}));

document.getElementById("open").addEventListener("click", () => run(() => openTask(client, host, selection)));

document.getElementById("save").addEventListener("click", () => run(() => saveVersion(client, host, selection)));

document.getElementById("publish").addEventListener("click", () => run(() => {
  const description = descriptionEl.value;
  return publish(client, host, selection, description);
}));

document.getElementById("handin").addEventListener("click", () => run(async () => {
  const result = await handIn(client, selection, statusEl.value);
  if (result.ok) await reloadTasks();
  return result;
}));

tasksEl.addEventListener("change", () => {
  const task = selectedTask();
  if (task && task.type) fillStatuses(task.type);
});

discover().then((found) => {
  client = new AgentClient({ url: found.url, token: found.token });
  return reloadTasks();
}).then(async (result) => {
  show(result.message);
  if (listed[0]) {
    tasksEl.selectedIndex = 0;
    await fillStatuses(listed[0].type);
  }
}).catch((error) => {
  show(error && error.message ? error.message : error);
});
