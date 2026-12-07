/**
 * The integrations' i18n layer for UXP panels (ADR-0032). English is the primary language.
 * The same table as integrations/common/coreline_common/strings.json; client.test.js checks they match.
 * Placeholders are `{name}`. A missing id renders as the id itself, so a typo is visible.
 */

export const STRINGS = Object.freeze({
  "panel.title": "Coreline",
  "panel.tasks": "Tasks",
  "column.name": "Name",
  "column.status": "Status",
  "column.due": "Due",
  "button.use": "Use",
  "button.open": "Open",
  "button.save_version": "Save version",
  "button.publish": "Publish",
  "button.hand_in": "Hand in",
  "button.refresh": "Refresh",
  "tip.use": "Use the selected task for Open, Save version, Publish, and Hand in",
  "tip.open": "Open the newest work file already on disk for the active task",
  "tip.save_version": "Save this file as the next work file version",
  "tip.publish": "Save this file, then publish it",
  "tip.hand_in": "Set the active task's status to the one picked in the dropdown",
  "tip.refresh": "Reload the task list and the active task from the agent",
  "tip.shelf": "Open the Coreline panel",
  "label.description": "Description (optional)",
  "label.status": "Status",
  "label.active_task": "Active task: {task}",
  "status.none": "No status",
  "status.pick": "Pick a status",
  "pref.app_key": "App key",
  "pref.ext": "Extension",
  "pref.work_template": "Work file template",
  "pref.publish_template": "Publish template",
  "pref.link_types": "Linked entity types",
  "pref.default_link": "Default linked entity type",
  "tasks.listed": "{count} tasks",
  "task.using": "Using {task}",
  "task.none": "No active task. Select one in the list and press Use.",
  "coreline.off": "Coreline is switched off for this project in the project configuration.",
  "task.pick_row": "Select a task in the list first",
  "open.unsaved": "This file has unsaved changes. Save or discard your changes first.",
  "open.none": "No work file on disk for this task yet",
  "open.done": "Opened {path}",
  "save.no_path": "The agent did not return a work file path",
  "save.exists": "A file already exists at {path}. Press Save version again to get the next version.",
  "save.done": "Saved version {version}: {path}",
  "save.done_path": "Saved {path}",
  "publish.no_path": "Save the scene first (Save version)",
  "publish.done": "Published version {version}",
  "publish.done_plain": "Published",
  "hand_in.pick": "Pick a status",
  "hand_in.no_version": "The task record has no version",
  "hand_in.no_field": "No status field on this type",
  "hand_in.done": "Status updated",
  "error.unreachable": "The Coreline agent is not reachable at {url} ({reason})",
  "error.http": "{method} {path}: {message}",
  "error.timeout": "The agent did not answer {path} within {seconds} s. It may still be working: check Coreline before you try again.",
  "error.timeout_publish": "Publishing is taking longer than {seconds} s. The agent may still finish it: check the task's published files in Coreline before you publish again.",
  "error.agent_file": "Cannot read ~/.coreline/agent.json. Start the Coreline agent, then reopen this panel.",
  "error.api_missing": "{what} is not available in this version of {app}",
  "error.nothing_open": "Nothing is open in {app}",
  "error.open_failed": "{app} did not open the file",
  "error.save_failed": "{app} did not save the file"
});

/** English text for `key`, with `{name}` placeholders filled from `params`. */
export function text(key, params = {}) {
  const template = Object.prototype.hasOwnProperty.call(STRINGS, key) ? STRINGS[key] : key;
  return template.replace(/\{(\w+)\}/g, (whole, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole));
}

/** Fills every element under `root` that has `data-i18n` (text), `data-i18n-placeholder`, or `data-i18n-title`. */
export function localize(root) {
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = text(el.getAttribute("data-i18n"));
  for (const attr of ["placeholder", "title"]) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, text(el.getAttribute(`data-i18n-${attr}`)));
  }
}
