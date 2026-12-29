/**
 * The integrations' i18n layer for UXP panels (ADR-0032, ADR-0121). English is the primary language.
 * The same tables as integrations/common/coreline_common/strings.json and strings.<language>.json; client.test.js checks
 * they match. Placeholders are `{name}`. A value is a string, or a plural object chosen by the `count` parameter. A key
 * missing in a language falls back to English; an unknown key renders as the key itself, so a typo is visible.
 */

/** Languages the panels ship, English first. Same list as UI_LANGUAGES in packages/shared. */
export const LANGUAGES = Object.freeze(["en", "ru"]);

export const CATALOGS = Object.freeze({
  en: Object.freeze({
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
    "tasks.listed": {
      "one": "{count} task",
      "other": "{count} tasks"
    },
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
  }),
  ru: Object.freeze({
    "panel.title": "Coreline",
    "panel.tasks": "Задачи",
    "column.name": "Название",
    "column.status": "Статус",
    "column.due": "Срок",
    "button.use": "Выбрать",
    "button.open": "Открыть",
    "button.save_version": "Сохранить версию",
    "button.publish": "Опубликовать",
    "button.hand_in": "Сдать",
    "button.refresh": "Обновить",
    "tip.use": "Сделать выбранную задачу активной для «Открыть», «Сохранить версию», «Опубликовать» и «Сдать»",
    "tip.open": "Открыть последний рабочий файл активной задачи, который уже есть на диске",
    "tip.save_version": "Сохранить этот файл как следующую версию рабочего файла",
    "tip.publish": "Сохранить этот файл и опубликовать его",
    "tip.hand_in": "Поставить активной задаче статус, выбранный в списке",
    "tip.refresh": "Заново загрузить список задач и активную задачу из агента",
    "tip.shelf": "Открыть панель Coreline",
    "label.description": "Описание (необязательно)",
    "label.status": "Статус",
    "label.active_task": "Активная задача: {task}",
    "status.none": "Нет статуса",
    "status.pick": "Выберите статус",
    "pref.app_key": "Ключ программы",
    "pref.ext": "Расширение",
    "pref.work_template": "Шаблон рабочего файла",
    "pref.publish_template": "Шаблон публикации",
    "pref.link_types": "Типы связанных сущностей",
    "pref.default_link": "Тип связанной сущности по умолчанию",
    "tasks.listed": {
      "one": "{count} задача",
      "few": "{count} задачи",
      "many": "{count} задач",
      "other": "{count} задачи"
    },
    "task.using": "Выбрана задача {task}",
    "task.none": "Нет активной задачи. Выберите задачу в списке и нажмите «Выбрать».",
    "coreline.off": "Coreline отключён для этого проекта в настройках проекта.",
    "task.pick_row": "Сначала выберите задачу в списке",
    "open.unsaved": "В этом файле есть несохранённые изменения. Сначала сохраните или отмените их.",
    "open.none": "Для этой задачи на диске ещё нет рабочего файла",
    "open.done": "Открыт {path}",
    "save.no_path": "Агент не вернул путь к рабочему файлу",
    "save.exists": "Файл {path} уже существует. Нажмите «Сохранить версию» ещё раз, чтобы получить следующую версию.",
    "save.done": "Сохранена версия {version}: {path}",
    "save.done_path": "Сохранено: {path}",
    "publish.no_path": "Сначала сохраните сцену («Сохранить версию»)",
    "publish.done": "Опубликована версия {version}",
    "publish.done_plain": "Опубликовано",
    "hand_in.pick": "Выберите статус",
    "hand_in.no_version": "У записи задачи нет версии",
    "hand_in.no_field": "У этого типа нет поля статуса",
    "hand_in.done": "Статус обновлён",
    "error.unreachable": "Агент Coreline недоступен по адресу {url} ({reason})",
    "error.http": "{method} {path}: {message}",
    "error.timeout": "Агент не ответил на {path} за {seconds} с. Возможно, он ещё работает: проверьте Coreline, прежде чем повторять.",
    "error.timeout_publish": "Публикация идёт дольше {seconds} с. Агент может ещё её завершить: проверьте опубликованные файлы задачи в Coreline, прежде чем публиковать снова.",
    "error.agent_file": "Не удаётся прочитать ~/.coreline/agent.json. Запустите агент Coreline и откройте эту панель снова.",
    "error.api_missing": "{what} недоступно в этой версии {app}",
    "error.nothing_open": "В {app} ничего не открыто",
    "error.open_failed": "{app} не открыл файл",
    "error.save_failed": "{app} не сохранил файл"
  }),
});

/** The English table, the source of truth. */
export const STRINGS = CATALOGS.en;

// Locale names some systems report instead of a code.
const NAMES = { english: "en", russian: "ru" };
let current = "en";

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** The shipped language a locale tag names ("ru_RU", "ru-RU", "Russian_Russia", "ru"), else null. */
export function normalize(tag) {
  if (typeof tag !== "string") return null;
  const head = tag.trim().toLowerCase().split(/[-_.@\s]/)[0];
  const code = has(NAMES, head) ? NAMES[head] : head;
  return LANGUAGES.includes(code) ? code : null;
}

/** The account's language when it is one we ship, else the host program's, else English. */
export function resolveLanguage(account, host) {
  return normalize(account) || normalize(host) || "en";
}

/** Makes `code` the language of `text`; an unknown code means English. Returns the language set. */
export function setLanguage(code) {
  current = normalize(code) || "en";
  return current;
}

/** The language `text` uses now. */
export function language() {
  return current;
}

/** CLDR plural category of `count` in language `code` (integers; anything else is "other"). */
export function pluralCategory(code, count) {
  if (typeof count !== "number" || !Number.isInteger(count)) return "other";
  const n = Math.abs(count);
  if (code === "ru") {
    if (n % 10 === 1 && n % 100 !== 11) return "one";
    if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return "few";
    return "many";
  }
  return n === 1 ? "one" : "other";
}

function template(key, params) {
  for (const code of [current, "en"]) {
    const value = has(CATALOGS[code], key) ? CATALOGS[code][key] : undefined;
    if (value && typeof value === "object") {
      const form = value[pluralCategory(code, params.count)] || value.other;
      if (typeof form === "string") return form;
    } else if (typeof value === "string") {
      return value;
    }
  }
  return key;
}

/** Text for `key` in the current language, with `{name}` placeholders filled from `params`. */
export function text(key, params = {}) {
  return template(key, params).replace(/\{(\w+)\}/g, (whole, name) => (has(params, name) ? String(params[name]) : whole));
}

/** Fills every element under `root` that has `data-i18n` (text), `data-i18n-placeholder`, or `data-i18n-title`. */
export function localize(root) {
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = text(el.getAttribute("data-i18n"));
  for (const attr of ["placeholder", "title"]) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, text(el.getAttribute(`data-i18n-${attr}`)));
  }
}
