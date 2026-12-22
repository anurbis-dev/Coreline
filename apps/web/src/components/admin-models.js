// Admin panel, Settings: the studio models as forms (plan A7) instead of JSON through the CLI. The task model
// (ADR-0058: the task type and its name, status, link, step, dates and dependencies; templates; time logs, ADR-0059)
// and the workload model (ADR-0064: the person type, the task fields that assign and bid, bookings). Each slot offers
// only the fields that can fill it (lib/model-forms.js); the server checks the whole model when it is saved, and its
// refusal is shown next to the slot it names.
// Setting keys and slot paths are in single quotes: the locales test reads double-quoted dotted strings as keys.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, formRow, hintLine } from "../lib/form.js";
import { BOOKING_SLOTS, problemPath, slotFields, TASK_SLOTS, TIME_LOG_SLOTS, WORKLOAD_GROUP_SLOT, WORKLOAD_TASK_SLOTS } from "../lib/model-forms.js";
import { choicesOf, loadSchema } from "../lib/schema.js";
import { showError } from "../ui/toast.js";
import { button } from "./admin-schema.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/model-forms.js").Slot} Slot
 * @typedef {Record<string, any>} Model a model as the setting stores it
 */

/**
 * The models section of the Settings screen, on its own: it loads the schema itself (the settings form above does not
 * wait for it), shows its own loading and failure, and draws only itself again after a model is saved, so an edit not
 * saved yet in the settings form stays.
 * @param {HTMLElement} el
 * @param {Record<string, unknown>} settings the stored settings, as the screen read them
 * @param {string} [message] the result of the last save
 */
export async function mountModels(el, settings, message = "") {
  if (!el.firstChild) render(el, h("p", { class: "ct-muted" }, t("app.loading")));
  el.setAttribute("aria-busy", "true");
  try {
    const schema = await loadSchema();
    const saved = (/** @type {string} */ text) =>
      api("GET", "/settings").then(
        (/** @type {{ settings: Record<string, unknown> }} */ res) => mountModels(el, res.settings, text),
        (e) => showError(e),
      );
    render(el, modelsSection(schema, settings, saved, message));
  } catch (e) {
    render(el, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)));
  } finally {
    el.setAttribute("aria-busy", "false");
  }
}

/**
 * Each model's summary, Edit and Switch off.
 * @param {Schema} schema
 * @param {Record<string, unknown>} settings
 * @param {(message: string) => void} saved draws the section again after a save
 * @param {string} message
 */
function modelsSection(schema, settings, saved, message) {
  const tasks = /** @type {Model | null} */ (settings['tasks.model'] ?? null);
  const workload = /** @type {Model | null} */ (settings['workload.model'] ?? null);
  /**
   * @param {'tasks.model' | 'workload.model'} key
   * @param {Model | null} model
   * @param {() => void} edit
   */
  const card = (key, model, edit) => {
    // The workload reads tasks through the task model: the task model goes off only after it.
    const blocked = key === 'tasks.model' && workload !== null;
    const off = model
      ? h(
          "button",
          {
            type: "button",
            class: "ct-button",
            disabled: blocked,
            title: blocked ? t("models.offBlocked") : null,
            onclick: () => void switchOff(key, () => saved(t("models.switchedOff"))),
          },
          t("models.off"),
        )
      : null;
    return h(
      "div",
      { class: "ct-models__card" },
      h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t(key === 'tasks.model' ? "models.tasks" : "models.workload")), h("span", { class: "ct-admin__actions" }, button(t("admin.edit"), edit), off)),
      h("p", { class: "ct-muted" }, t(key === 'tasks.model' ? "models.tasksIntro" : "models.workloadIntro")),
      blocked ? h("p", { class: "ct-muted" }, t("models.offBlocked")) : null,
      model ? h("dl", { class: "ct-models__summary" }, summary(schema, key, model, tasks)) : h("p", { class: "ct-muted" }, t("models.isOff")),
    );
  };
  return h(
    "section",
    { class: "ct-models" },
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("models.title")), h("span", { class: "ct-muted", role: "status" }, message)),
    card('tasks.model', tasks, () => editTasks(schema, tasks, () => saved(t("settings.saved")))),
    card('workload.model', workload, () => editWorkload(schema, workload, tasks, () => saved(t("settings.saved")))),
  );
}

/**
 * A model's slots as terms and their fields' labels.
 * @param {Schema} schema
 * @param {'tasks.model' | 'workload.model'} key
 * @param {Model} model
 * @param {Model | null} tasks
 */
function summary(schema, key, model, tasks) {
  const typeLabel = (/** @type {string | null | undefined} */ k) => (k ? (typeOf(schema, k)?.labelPlural ?? k) : t("models.empty"));
  const fieldLabel = (/** @type {string | null | undefined} */ type, /** @type {string | null | undefined} */ k) =>
    k ? (typeOf(schema, type ?? "")?.fields.find((f) => f.key === k)?.label ?? k) : t("models.empty");
  /** @type {[string, string][]} */
  const rows = [];
  if (key === 'tasks.model') {
    rows.push([t("models.taskType"), typeLabel(model.type)]);
    for (const s of TASK_SLOTS) rows.push([t(`models.slot.${s.key}`), fieldLabel(model.type, model[s.key])]);
    rows.push([t("models.templates"), model.templates ? t("models.templatesPair", { type: typeLabel(model.templates.type), item: typeLabel(model.templates.itemType) }) : t("models.none")]);
    rows.push([t("models.timeLogs"), model.timeLogs ? typeLabel(model.timeLogs.type) : t("models.none")]);
  } else {
    rows.push([t("models.personType"), typeLabel(model.person)]);
    rows.push([t("models.slot.group"), fieldLabel(model.person, model.group)]);
    rows.push([t("models.slot.assignees"), fieldLabel(tasks?.type, model.tasks?.assignees)]);
    rows.push([t("models.slot.bid"), fieldLabel(tasks?.type, model.tasks?.bid)]);
    rows.push([t("models.hoursPerDay"), String(model.hoursPerDay ?? 8)]);
    rows.push([t("models.bookings"), model.bookings ? typeLabel(model.bookings.type) : t("models.none")]);
  }
  return rows.flatMap(([term, value]) => [h("dt", {}, term), h("dd", {}, value)]);
}

/** @param {Schema} schema @param {string} key */
const typeOf = (schema, key) => schema.entityTypes.find((x) => x.key === key);

/**
 * Switches a model off once the administrator confirms: the features that read it go with it.
 * @param {'tasks.model' | 'workload.model'} key
 * @param {() => void} saved
 */
async function switchOff(key, saved) {
  const ok = await confirmAction(t("models.offTitle"), t(key === 'tasks.model' ? "models.offTasksText" : "models.offWorkloadText"), t("models.off"), () => api("PATCH", "/settings", { [key]: null }));
  if (ok) saved();
}

/**
 * A dialog that draws its body again on each change (slots follow the chosen types), and saves one setting. A
 * refusal from the server is shown next to the slot it names (`data-path`), or above the buttons.
 * Slots that must be filled and are empty are marked before anything is sent.
 * @param {{ title: string, setting: 'tasks.model' | 'workload.model', draw: (redraw: () => void) => import("../lib/dom.js").Child[], read: () => Model, missing: () => string[], saved: () => void }} o
 */
function modelDialog(o) {
  const body = h("div", { class: "ct-dialog__body ct-form ct-models__form" });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const save = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("form.save"));
  const redraw = () => render(body, o.draw(redraw));
  /**
   * Shows a problem next to the slot a path names; false when the form has no such slot.
   * @param {string} path
   * @param {string} text
   */
  const mark = (path, text) => {
    const at = /** @type {HTMLElement | null} */ (body.querySelector(`[data-path="${path}"]`));
    if (!at) return false;
    at.setAttribute("aria-invalid", "true");
    at.closest(".ct-form__field")?.append(h("p", { class: "ct-form__error ct-models__problem", role: "alert" }, text));
    if (!body.contains(document.activeElement) || document.activeElement?.getAttribute("aria-invalid") !== "true") at.focus();
    return true;
  };
  const dialog = h(
    "dialog",
    { class: "ct-dialog ct-dialog--wide", "aria-label": o.title },
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          error.textContent = "";
          for (const el of body.querySelectorAll(".ct-models__problem")) el.remove();
          for (const el of body.querySelectorAll("[aria-invalid=true]")) el.setAttribute("aria-invalid", "false");
          const missing = o.missing();
          if (missing.length) {
            for (const path of missing) mark(path, t("models.required"));
            return;
          }
          save.disabled = true;
          try {
            await api("PATCH", "/settings", { [o.setting]: o.read() });
            dialog.close();
            o.saved();
          } catch (err) {
            const text = err instanceof ApiError ? err.message : errorText(err);
            const { path, text: what } = problemPath(text, o.setting);
            if (!path || !mark(path, what)) error.textContent = errorText(err);
          } finally {
            save.disabled = false;
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, o.title),
      body,
      error,
      h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel")), save),
    ),
  );
  redraw();
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * A labelled select.
 * @param {{ label: string, path: string, value: string | null | undefined, options: { value: string, label: string }[], none?: string, hint?: string, onchange: (value: string | null) => void }} o
 */
function select(o) {
  const id = `ct-model-${o.path.replace(/\W/g, "-")}`;
  const known = o.options.some((x) => x.value === o.value);
  const el = h(
    "select",
    { class: "ct-input", id, "data-path": o.path, onchange: (/** @type {Event} */ e) => o.onchange(/** @type {HTMLSelectElement} */ (e.target).value || null) },
    o.none !== undefined ? h("option", { value: "", selected: !o.value }, o.none) : null,
    o.options.map((x) => h("option", { value: x.value, selected: x.value === o.value }, x.label)),
    // A value that no longer fits (a field retyped or retired) stays visible, so the save says what is wrong with it.
    o.value && !known ? h("option", { value: o.value, selected: true }, t("models.stale", { key: o.value })) : null,
  );
  return formRow(o.label, el, { id, hint: o.hint });
}

/**
 * A slot's select: the fields of `type` that can fill it.
 * @param {EntityType | undefined} type
 * @param {Slot} slot
 * @param {string} path
 * @param {string | null | undefined} value
 * @param {(value: string | null) => void} onchange
 * @param {Record<string, string | null | undefined>} [context]
 */
function slotSelect(type, slot, path, value, onchange, context) {
  return select({
    label: t(`models.slot.${slot.key}`),
    path,
    value,
    options: slotFields(type, slot, context).map((f) => ({ value: f.key, label: `${f.label} (${f.key})` })),
    ...(slot.optional ? { none: t("models.notUsed") } : { none: t("models.choose") }),
    onchange,
  });
}

/**
 * Checkboxes for some values of a choice field.
 * @param {{ label: string, path: string, choices: import("../lib/schema.js").Choice[], value: string[], onchange: (value: string[]) => void, hint?: string }} o
 */
function valueChecks(o) {
  return h(
    "fieldset",
    { class: "ct-form__field ct-form__checks ct-models__checks", "data-path": o.path, tabindex: "-1" },
    h("legend", { class: "ct-label" }, o.label),
    o.choices.length || o.value.length
      ? [...o.choices, ...o.value.filter((v) => !o.choices.some((c) => c.key === v)).map((v) => ({ key: v, label: t("models.stale", { key: v }) }))].map((c) =>
          h(
            "label",
            { class: "ct-check" },
            h("input", {
              type: "checkbox",
              checked: o.value.includes(c.key),
              onchange: (/** @type {Event} */ e) => o.onchange(/** @type {HTMLInputElement} */ (e.target).checked ? [...o.value, c.key] : o.value.filter((v) => v !== c.key)),
            }),
            c.label ?? c.key,
          ),
        )
      : h("p", { class: "ct-muted" }, t("models.noValues")),
    hintLine(o.hint),
  );
}

/**
 * A switch that shows a part of the model.
 * @param {string} label
 * @param {boolean} on
 * @param {(on: boolean) => void} onchange
 */
function partSwitch(label, on, onchange) {
  return h("label", { class: "ct-check ct-models__part" }, h("input", { type: "checkbox", checked: on, onchange: (/** @type {Event} */ e) => onchange(/** @type {HTMLInputElement} */ (e.target).checked) }), label);
}

/** @param {Schema} schema */
const typeOptions = (schema) => schema.entityTypes.filter((x) => x.key !== "project").map((x) => ({ value: x.key, label: `${x.labelPlural} (${x.key})` }));

/**
 * The task model's form.
 * @param {Schema} schema
 * @param {Model | null} current
 * @param {() => void} saved
 */
function editTasks(schema, current, saved) {
  /** @type {Model} */
  const m = structuredClone(current ?? { type: null });
  const statusChoices = () => {
    const f = typeOf(schema, m.type)?.fields.find((x) => x.key === m.status);
    return f ? choicesOf(schema, f) : [];
  };
  modelDialog({
    title: t("models.tasks"),
    setting: 'tasks.model',
    saved,
    read: () => {
      /** @type {Model} */
      const out = { type: m.type };
      for (const s of TASK_SLOTS) out[s.key] = m[s.key] ?? null;
      out.templates = m.templates ? { type: m.templates.type, itemType: m.templates.itemType } : null;
      // Left out when off, as a model written by hand would be.
      // The statuses that ask are drawn only with a status field: without one, none is sent.
      if (m.timeLogs) out.timeLogs = { ...m.timeLogs, description: m.timeLogs.description ?? null, askOn: m.status ? (m.timeLogs.askOn ?? []) : [] };
      return out;
    },
    missing: () => [
      ...(m.type ? [] : ["type"]),
      ...(m.templates ? ["type", "itemType"].filter((k) => !m.templates[k]).map((k) => `templates.${k}`) : []),
      ...(m.timeLogs ? [...(m.timeLogs.type ? [] : ["timeLogs"]), ...TIME_LOG_SLOTS.filter((s) => !s.optional && !m.timeLogs[s.key]).map((s) => `timeLogs.${s.key}`)] : []),
    ],
    draw: (redraw) => {
      const task = typeOf(schema, m.type);
      const set = (/** @type {string} */ k) => (/** @type {any} */ v) => {
        m[k] = v;
        redraw();
      };
      return [
        select({ label: t("models.taskType"), path: "type", value: m.type, options: typeOptions(schema), none: t("models.choose"), onchange: set("type") }),
        task ? h("div", { class: "ct-form ct-form--columns ct-models__grid" }, TASK_SLOTS.map((s) => slotSelect(task, s, s.key, m[s.key], set(s.key)))) : null,
        task
          ? h(
              "div",
              { class: "ct-form__section ct-models__part-box" },
              partSwitch(t("models.templates"), Boolean(m.templates), (on) => set("templates")(on ? { type: null, itemType: null } : null)),
              m.templates
                ? h(
                    "div",
                    { class: "ct-form ct-form--columns ct-models__grid" },
                    select({ label: t("models.templateType"), path: 'templates.type', value: m.templates.type, options: typeOptions(schema), none: t("models.choose"), onchange: (v) => ((m.templates.type = v), redraw()) }),
                    select({ label: t("models.templateItemType"), path: 'templates.itemType', value: m.templates.itemType, options: typeOptions(schema), none: t("models.choose"), onchange: (v) => ((m.templates.itemType = v), redraw()) }),
                  )
                : null,
            )
          : null,
        task
          ? h(
              "div",
              { class: "ct-form__section ct-models__part-box" },
              partSwitch(t("models.timeLogs"), Boolean(m.timeLogs), (on) => set("timeLogs")(on ? { type: null, askOn: [] } : null)),
              m.timeLogs
                ? [
                    select({
                      label: t("models.timeLogType"),
                      path: "timeLogs",
                      value: m.timeLogs.type,
                      options: typeOptions(schema),
                      none: t("models.choose"),
                      onchange: (v) => ((m.timeLogs.type = v), redraw()),
                    }),
                    h(
                      "div",
                      { class: "ct-form ct-form--columns ct-models__grid" },
                      TIME_LOG_SLOTS.map((s) => slotSelect(typeOf(schema, m.timeLogs.type), s, `timeLogs.${s.key}`, m.timeLogs[s.key], (v) => ((m.timeLogs[s.key] = v), redraw()), { task: m.type })),
                    ),
                    m.status
                      ? valueChecks({ label: t("models.askOn"), hint: t("models.askOnHint"), path: 'timeLogs.askOn', choices: statusChoices(), value: m.timeLogs.askOn ?? [], onchange: (v) => ((m.timeLogs.askOn = v), redraw()) })
                      : h("p", { class: "ct-muted" }, t("models.askOnNeedsStatus")),
                  ]
                : null,
            )
          : null,
      ];
    },
  });
}

/**
 * The workload model's form.
 * @param {Schema} schema
 * @param {Model | null} current
 * @param {Model | null} tasks the task model: the workload reads tasks through it
 * @param {() => void} saved
 */
function editWorkload(schema, current, tasks, saved) {
  if (!tasks?.type) {
    showError(t("models.workloadNeedsTasks"));
    return;
  }
  /** @type {Model} */
  const m = structuredClone(current ?? { person: null, group: null, tasks: { assignees: null, bid: null, closed: [] }, bookings: null, hoursPerDay: 8 });
  m.tasks = { closed: [], ...m.tasks };
  const task = typeOf(schema, tasks.type);
  const statusField = task?.fields.find((x) => x.key === tasks.status);
  modelDialog({
    title: t("models.workload"),
    setting: 'workload.model',
    saved,
    read: () => ({
      person: m.person,
      group: m.group ?? null,
      // The statuses that no longer count are drawn only with the task model's status field: without it, none is sent.
      tasks: { assignees: m.tasks.assignees, bid: m.tasks.bid, closed: statusField ? (m.tasks.closed ?? []) : [] },
      bookings: m.bookings ? { ...m.bookings, leave: m.bookings.kind ? (m.bookings.leave ?? []) : [] } : null,
      hoursPerDay: Number(m.hoursPerDay) || 8,
    }),
    missing: () => [
      ...(m.person ? [] : ["person"]),
      ...WORKLOAD_TASK_SLOTS.filter((s) => !m.tasks[s.key]).map((s) => `tasks.${s.key}`),
      ...(m.bookings ? [...(m.bookings.type ? [] : ["bookings"]), ...BOOKING_SLOTS.filter((s) => !s.optional && !m.bookings[s.key]).map((s) => `bookings.${s.key}`)] : []),
    ],
    draw: (redraw) => {
      const person = typeOf(schema, m.person);
      const booking = m.bookings ? typeOf(schema, m.bookings.type) : undefined;
      const kind = booking?.fields.find((x) => x.key === m.bookings?.kind);
      const hours = h("input", {
        class: "ct-input",
        id: "ct-model-hours",
        type: "number",
        min: "1",
        max: "24",
        step: "0.5",
        "data-path": "hoursPerDay",
        value: String(m.hoursPerDay ?? 8),
        onchange: (/** @type {Event} */ e) => (m.hoursPerDay = Number(/** @type {HTMLInputElement} */ (e.target).value)),
      });
      return [
        h("p", { class: "ct-muted" }, t("models.workloadTasks", { type: task?.labelPlural ?? tasks.type })),
        h(
          "div",
          { class: "ct-form ct-form--columns ct-models__grid" },
          select({ label: t("models.personType"), path: "person", value: m.person, options: typeOptions(schema), none: t("models.choose"), onchange: (v) => ((m.person = v), redraw()) }),
          slotSelect(person, WORKLOAD_GROUP_SLOT, "group", m.group, (v) => ((m.group = v), redraw())),
          WORKLOAD_TASK_SLOTS.map((s) => slotSelect(task, s, `tasks.${s.key}`, m.tasks[s.key], (v) => ((m.tasks[s.key] = v), redraw()), { person: m.person })),
          h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-model-hours" }, t("models.hoursPerDay")), hours),
        ),
        statusField
          ? valueChecks({ label: t("models.closed"), hint: t("models.closedHint"), path: 'tasks.closed', choices: choicesOf(schema, statusField), value: m.tasks.closed, onchange: (v) => ((m.tasks.closed = v), redraw()) })
          : null,
        h(
          "div",
          { class: "ct-form__section ct-models__part-box" },
          partSwitch(t("models.bookings"), Boolean(m.bookings), (on) => {
            m.bookings = on ? { type: null, person: null, project: null, kind: null, leave: [], from: null, to: null, percent: null } : null;
            redraw();
          }),
          m.bookings
            ? [
                select({ label: t("models.bookingType"), path: "bookings", value: m.bookings.type, options: typeOptions(schema), none: t("models.choose"), onchange: (v) => ((m.bookings.type = v), redraw()) }),
                h(
                  "div",
                  { class: "ct-form ct-form--columns ct-models__grid" },
                  BOOKING_SLOTS.map((s) => slotSelect(booking, s, `bookings.${s.key}`, m.bookings[s.key], (v) => ((m.bookings[s.key] = v), redraw()), { person: m.person })),
                ),
                kind ? valueChecks({ label: t("models.leave"), hint: t("models.leaveHint"), path: 'bookings.leave', choices: choicesOf(schema, kind), value: m.bookings.leave ?? [], onchange: (v) => ((m.bookings.leave = v), redraw()) }) : null,
              ]
            : null,
        ),
      ];
    },
  });
}
