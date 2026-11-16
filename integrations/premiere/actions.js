/**
 * The six panel actions shared by UXP hosts. No host imports.
 * Messages match integrations/common/actions.py. Status keys come from the caller.
 */

import { AgentError, contextTask } from "./client.js";

function asId(value) {
  if (typeof value === "boolean" || value == null || value === "") {
    throw new TypeError("expected an integer id");
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n)) {
    throw new TypeError("expected an integer id");
  }
  return n;
}

function result(ok, message, path = null, extra = {}) {
  return { ok: Boolean(ok), message, path, ...extra };
}

function valuesFor(host) {
  return { app: host.appKey, ext: host.ext };
}

function fail(error, extra) {
  if (!(error instanceof AgentError)) throw error;
  return result(false, error.message, null, extra);
}

export class Selection {
  constructor() {
    this.task = null;
    this._picked = false;
  }

  choose(entityType, recordId) {
    this.task = [entityType, asId(recordId)];
    this._picked = true;
  }

  async resolve(client) {
    if (this._picked) return this.task;
    const task = await contextTask(client);
    this.task = task;
    this._picked = true;
    return task;
  }
}

async function taskOf(client, selection) {
  const task = await selection.resolve(client);
  if (!task || !task[0] || task[1] == null) return null;
  return [task[0], asId(task[1])];
}

export async function listTasks(client) {
  let data;
  try {
    data = await client.view("my_tasks");
  } catch (error) {
    return fail(error, { tasks: [] });
  }
  const records = data && Array.isArray(data.records) ? data.records : [];
  const tasks = records.map((rec) => {
    const row = rec && typeof rec === "object" ? rec : {};
    const fields = row.fields && typeof row.fields === "object" && !Array.isArray(row.fields) ? row.fields : {};
    return {
      type: row.type ?? null,
      id: row.id ?? null,
      version: row.version ?? null,
      name: fields.name ?? null,
      status: fields.status ?? null,
      due: fields.due ?? null,
    };
  });
  return result(true, `${tasks.length} tasks`, null, { tasks });
}

export async function useTask(client, selection, entityType, recordId) {
  const id = asId(recordId);
  try {
    await client.setContext(entityType, id);
  } catch (error) {
    return fail(error);
  }
  selection.choose(entityType, id);
  return result(true, `Using ${entityType} ${id}`);
}

export async function openTask(client, host, selection) {
  let found;
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "No task selected");
    found = await client.workfile(task[0], task[1], host.workTemplate, valuesFor(host), true);
  } catch (error) {
    return fail(error);
  }
  if (!found || found.exists !== true || !found.path) {
    return result(false, "No work file on disk for this task yet");
  }
  await host.openFile(found.path);
  return result(true, `Opened ${found.path}`, found.path);
}

export async function saveVersion(client, host, selection) {
  let target;
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "No task selected");
    target = await client.workfile(task[0], task[1], host.workTemplate, valuesFor(host));
  } catch (error) {
    return fail(error);
  }
  const path = target && target.path;
  if (!path) return result(false, "The agent did not return a work file path");
  await host.saveAs(path);
  const version = target.version;
  const message = version != null ? `Saved version ${version}: ${path}` : `Saved ${path}`;
  return result(true, message, path);
}

export async function publish(client, host, selection, description) {
  let task;
  let savedPath;
  let posted;
  try {
    task = await taskOf(client, selection);
    if (!task) return result(false, "No task selected");
    await host.save();
    savedPath = await host.currentPath();
    if (!savedPath) return result(false, "Save the scene first (Save version)");
    posted = await client.publish(task[0], task[1], host.publishTemplate, savedPath, valuesFor(host), description);
  } catch (error) {
    return fail(error);
  }
  const plan = posted && typeof posted === "object" ? posted.plan : null;
  const version = plan && typeof plan === "object" ? plan.version : null;
  const published = plan && typeof plan === "object" ? plan.path : null;
  const message = version != null ? `Published version ${version}` : "Published";
  return result(true, message, published || savedPath);
}

export async function handIn(client, selection, status) {
  if (!status) return result(false, "Pick a status");
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "No task selected");
    const rec = await client.record(task[0], task[1]);
    const version = rec && rec.version;
    if (typeof version !== "number" || !Number.isInteger(version)) {
      return result(false, "The task record has no version");
    }
    await client.update(task[0], task[1], version, { status });
  } catch (error) {
    return fail(error);
  }
  return result(true, "Status updated");
}

function statusField(fields) {
  const statusFields = fields.filter((field) => field && field.type === "status");
  for (const field of statusFields) {
    if (field.key === "status") return field;
  }
  return statusFields.length ? statusFields[0] : null;
}

export async function statusChoices(client, entityType) {
  let meta;
  try {
    meta = await client.meta(entityType);
  } catch (error) {
    return fail(error, { statuses: [] });
  }
  const fields = meta && Array.isArray(meta.fields) ? meta.fields : [];
  const field = statusField(fields);
  if (!field) return result(false, "No status field on this type", null, { statuses: [] });
  const statuses = Array.isArray(field.statuses) ? field.statuses.slice() : [];
  return result(true, "", null, { statuses });
}
