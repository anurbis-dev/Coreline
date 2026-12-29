/**
 * The six panel actions shared by UXP hosts. No host imports.
 * Same behaviour, codes, and messages as integrations/common/coreline_common/actions.py.
 * Status keys and the status field come from the schema, never from this file.
 *
 * Each function returns { ok, code, params, message, path }. `code` and `params`
 * are the strings.js id and its values; `message` is that text in the panel's
 * language, or the agent's own error text. `chooseLanguage` sets that language (ADR-0121).
 *
 * A host is { appKey, ext, workTemplate, publishTemplate, linkTypes, defaultLink,
 * currentPath(), hasUnsavedChanges(), fileExists(path), openFile(path), save(),
 * saveAs(path) }. A template may contain `{link}`; see templatesFor.
 */

import { AgentError, contextTask } from "./client.js";
import { language, resolveLanguage, setLanguage, text } from "./strings.js";

export const WORK_TEMPLATE = "{link}_work";
export const PUBLISH_TEMPLATE = "{link}_publish";
export const LINK_TYPES = Object.freeze(["shot", "asset"]);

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

function result(ok, code, path = null, params = {}, extra = {}) {
  return { ok: Boolean(ok), code, params, message: code ? text(code, params) : "", path, ...extra };
}

function fail(error, extra = {}) {
  if (!(error instanceof AgentError)) throw error;
  return { ...result(false, error.code || "", null, { ...(error.params || {}) }, extra), message: error.message };
}

function valuesFor(host, ext) {
  return { app: host.appKey, ext: ext || host.ext };
}

/** Lowercase extension of `path` without the dot, or null. */
export function extOf(path) {
  const name = String(path || "").split(/[\\/]/).pop() || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : null;
}

/**
 * The task this panel is using. `onChange(task)` is called after the task is set, for example
 * `Presence.setTask` (client.js); an error it throws is ignored.
 */
export class Selection {
  constructor(options = {}) {
    this.task = null;
    this._picked = false;
    this._onChange = options && typeof options.onChange === "function" ? options.onChange : null;
  }

  _changed() {
    if (!this._onChange) return;
    try {
      this._onChange(this.task);
    } catch {
      // The panel keeps working without the listener.
    }
  }

  choose(entityType, recordId) {
    this.task = [entityType, asId(recordId)];
    this._picked = true;
    this._changed();
  }

  async resolve(client) {
    if (this._picked) return this.task;
    const task = await contextTask(client);
    this.task = task;
    this._picked = true;
    this._changed();
    return task;
  }
}

async function taskOf(client, selection) {
  const task = await selection.resolve(client);
  if (!task || !task[0] || task[1] == null) return null;
  return [task[0], asId(task[1])];
}

/** The task record from the agent's cache, or {} when it cannot be read. */
async function recordOf(client, task) {
  try {
    const rec = await client.record(task[0], task[1]);
    return rec && typeof rec === "object" ? rec : {};
  } catch (error) {
    if (error instanceof AgentError) return {};
    throw error;
  }
}

function setting(host, name, fallback) {
  const value = host[name];
  return value == null || value === "" ? fallback : value;
}

/** The first of `linkTypes` that is the record's own type or the type of one of its entity links. */
export function linkType(record, linkTypes) {
  if (!record || typeof record !== "object") return null;
  const wanted = (linkTypes || []).filter((t) => typeof t === "string" && t);
  const found = new Set();
  if (wanted.includes(record.type)) found.add(record.type);
  const fields = record.fields && typeof record.fields === "object" && !Array.isArray(record.fields) ? record.fields : {};
  for (const value of Object.values(fields)) {
    if (value && typeof value === "object" && typeof value.type === "string" && Number.isInteger(value.id)) found.add(value.type);
  }
  return wanted.find((t) => found.has(t)) ?? null;
}

/** The project a record belongs to: its `project` link, the record itself for a project, or null. */
export function projectOf(record) {
  if (!record || typeof record !== "object") return null;
  if (record.type === "project" && Number.isInteger(record.id)) return record.id;
  const link = record.fields && typeof record.fields === "object" ? record.fields.project : null;
  return link && typeof link === "object" && Number.isInteger(link.id) ? link.id : null;
}

/**
 * Whether Coreline is switched off for a project, from the agent's GET /plugins answer (ADR-0056): the project lists
 * the program and its enabled plugins leave "coreline" out. A project that does not list the program, an unknown
 * project, or an answer in another shape is not "off": the panel then works as usual.
 */
export function corelineOff(answer) {
  return Boolean(answer && typeof answer === "object" && answer.used === true && Array.isArray(answer.plugins) && !answer.plugins.includes("coreline"));
}

/**
 * Coreline's state for the project at hand (ADR-0056). UXP panels are installed for every project, so a panel asks:
 * the project of the task it acts on, else the project the agent last started this program in. Answers
 * `{ off, project, message }`; `message` is the notice to show instead of the task actions when `off`. An agent that
 * cannot answer (not running, or older than GET /plugins) means "not off".
 */
export async function corelineState(client, appKey, task) {
  let project = null;
  if (task && task[0] && task[1] != null) project = projectOf(await recordOf(client, [task[0], asId(task[1])]));
  let answer;
  try {
    answer = await client.plugins(appKey, project);
  } catch (error) {
    if (error instanceof AgentError) return { off: false, project, message: "" };
    throw error;
  }
  const at = answer && Number.isInteger(answer.project) ? answer.project : project;
  return corelineOff(answer) ? { off: true, project: at, message: text("coreline.off") } : { off: false, project: at, message: "" };
}

/** [work template, publish template] for this task on this host. `{link}` becomes the linked entity type. */
export function templatesFor(host, record) {
  let linkTypes = setting(host, "linkTypes", LINK_TYPES);
  if (typeof linkTypes === "string") linkTypes = linkTypes.split(",").map((part) => part.trim());
  const link = linkType(record, linkTypes) ?? setting(host, "defaultLink", linkTypes[0] || "shot");
  return [
    setting(host, "workTemplate", WORK_TEMPLATE).replaceAll("{link}", link),
    setting(host, "publishTemplate", PUBLISH_TEMPLATE).replaceAll("{link}", link),
  ];
}

function taskLabel(task, record) {
  const fields = record && record.fields && typeof record.fields === "object" ? record.fields : {};
  const ident = `${task[0]} ${task[1]}`;
  return typeof fields.name === "string" && fields.name ? `${fields.name} (${ident})` : ident;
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
  return result(true, "tasks.listed", null, { count: tasks.length }, { tasks });
}

export async function useTask(client, selection, entityType, recordId) {
  const id = asId(recordId);
  try {
    await client.setContext(entityType, id);
  } catch (error) {
    return fail(error);
  }
  selection.choose(entityType, id);
  return result(true, "task.using", null, { task: `${entityType} ${id}` });
}

/**
 * The task Open, Save version, Publish, and Hand in act on, for the panel to show:
 * `task` ([type, id] or null), `label`, and the status dropdown for that task's
 * type (`field`, `statuses`, `statusMessage`). `ok` is false without a task;
 * panels then disable the actions.
 */
export async function activeTask(client, selection) {
  const empty = { task: null, label: "", field: null, statuses: [], statusMessage: "" };
  let task;
  try {
    task = await taskOf(client, selection);
  } catch (error) {
    return fail(error, empty);
  }
  if (!task) return result(false, "task.none", null, {}, empty);
  const label = taskLabel(task, await recordOf(client, task));
  const choices = await statusChoices(client, task[0]);
  return result(true, "label.active_task", null, { task: label }, {
    task,
    label,
    field: choices.field,
    statuses: choices.statuses || [],
    statusMessage: choices.ok ? "" : choices.message || "",
  });
}

export async function openTask(client, host, selection) {
  let found;
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "task.none");
    if (await host.hasUnsavedChanges()) return result(false, "open.unsaved");
    const [work] = templatesFor(host, await recordOf(client, task));
    found = await client.workfile(task[0], task[1], work, valuesFor(host), true);
  } catch (error) {
    return fail(error);
  }
  if (!found || found.exists !== true || !found.path) return result(false, "open.none");
  await host.openFile(found.path);
  return result(true, "open.done", found.path, { path: found.path });
}

export async function saveVersion(client, host, selection) {
  let target;
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "task.none");
    const [work] = templatesFor(host, await recordOf(client, task));
    target = await client.workfile(task[0], task[1], work, valuesFor(host));
  } catch (error) {
    return fail(error);
  }
  const path = target && target.path;
  if (!path) return result(false, "save.no_path");
  // Another seat may have saved this version since the agent looked. The next press gets the version after it.
  if (await host.fileExists(path)) return result(false, "save.exists", path, { path });
  await host.saveAs(path);
  const version = target.version;
  if (version == null) return result(true, "save.done_path", path, { path });
  return result(true, "save.done", path, { version, path });
}

export async function publish(client, host, selection, description) {
  let savedPath;
  let posted;
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "task.none");
    const [, template] = templatesFor(host, await recordOf(client, task));
    await host.save();
    savedPath = await host.currentPath();
    if (!savedPath) return result(false, "publish.no_path");
    posted = await client.publish(task[0], task[1], template, savedPath, valuesFor(host, extOf(savedPath)), description);
  } catch (error) {
    return fail(error);
  }
  const plan = posted && typeof posted === "object" ? posted.plan : null;
  const version = plan && typeof plan === "object" ? plan.version : null;
  const published = plan && typeof plan === "object" ? plan.path : null;
  if (version == null) return result(true, "publish.done_plain", published || savedPath);
  return result(true, "publish.done", published || savedPath, { version });
}

/** Sets the status field `field` (from statusChoices) to the key the artist picked. */
export async function handIn(client, selection, field, status) {
  if (!status) return result(false, "hand_in.pick");
  if (!field) return result(false, "hand_in.no_field");
  try {
    const task = await taskOf(client, selection);
    if (!task) return result(false, "task.none");
    const rec = await client.record(task[0], task[1]);
    const version = rec && rec.version;
    if (typeof version !== "number" || !Number.isInteger(version)) return result(false, "hand_in.no_version");
    await client.update(task[0], task[1], version, { [field]: status });
  } catch (error) {
    return fail(error);
  }
  return result(true, "hand_in.done");
}

function statusField(fields) {
  const statusFields = fields.filter((field) => field && field.type === "status");
  for (const field of statusFields) {
    if (field.key === "status") return field;
  }
  return statusFields.length ? statusFields[0] : null;
}

/**
 * Sets the panel language: the Coreline account's (GET /language), else `hostLocale`, else English. An agent that is
 * not reachable, too old to answer /language, or answering anything else counts as an account without a language. Returns the language in use.
 */
export async function chooseLanguage(client, hostLocale) {
  let account = null;
  try {
    const answer = await client.language();
    if (answer && typeof answer === "object") account = answer.language;
  } catch {
    // Any failure (unreachable, too old, a malformed answer) leaves the host's language.
  }
  return setLanguage(resolveLanguage(account, hostLocale));
}

/** Non-hidden statuses of the type's status field and that field's key, which handIn writes. */
export async function statusChoices(client, entityType) {
  let meta;
  try {
    // Status labels in the language the panel shows, resolved by the server (ADR-0119, ADR-0121).
    meta = await client.meta(entityType, language());
  } catch (error) {
    return fail(error, { field: null, statuses: [] });
  }
  const fields = meta && Array.isArray(meta.fields) ? meta.fields : [];
  const field = statusField(fields);
  if (!field) return result(false, "hand_in.no_field", null, {}, { field: null, statuses: [] });
  const statuses = Array.isArray(field.statuses) ? field.statuses.slice() : [];
  return result(true, "", null, {}, { field: field.key, statuses });
}
