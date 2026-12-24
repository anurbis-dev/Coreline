// Admin panel, task templates section (plan B3, ADR-0058): each template with the type it is for, whether it applies on
// create, its projects and its items; one editor for a template and its items, saved as one batch (one journal
// transaction). The template types and their fields come from `tasks.model` and ADR-0058's contract; the item fields
// copied to tasks from the schema (lib/template-editor.js).

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, confirmAction, errorText, openForm } from "../lib/form.js";
import { choicesOf, entityType, forgetSchema, loadSchema } from "../lib/schema.js";
import { orderSteps } from "../lib/step-columns.js";
import { ITEM, TEMPLATE, copiedFields, draftOf, draftOps, draftProblems } from "../lib/template-editor.js";
import { loadUiSettings, tasksModelOf } from "../lib/ui-settings.js";
import { iconButton } from "../ui/controls.js";
import { openMenu } from "../ui/popover.js";
import { button } from "./admin-schema.js";
import { durationText, readDuration } from "../lib/duration.js";

/**
 * @typedef {import("../lib/template-editor.js").Draft} Draft
 * @typedef {import("../lib/template-editor.js").DraftItem} DraftItem
 * @typedef {import("../lib/template-editor.js").Rec} Rec
 * @typedef {import("../lib/schema.js").Field} Field
 */

const MAX_TEMPLATES = 500;
const MAX_ITEMS = 5000;
/** The server's page size for /api/query. */
const PAGE = 1000;

/**
 * Every record a query matches, page by page, up to `max`.
 * @param {Record<string, unknown>} body
 * @param {number} max
 * @returns {Promise<Rec[]>}
 */
async function queryAll(body, max) {
  /** @type {Rec[]} */
  const out = [];
  /** @type {string | null} */
  let cursor = null;
  do {
    const res = /** @type {{ records: Rec[], nextCursor: string | null }} */ (await api("POST", "/query", { ...body, limit: Math.min(PAGE, max - out.length), ...(cursor ? { cursor } : {}) }));
    out.push(...res.records);
    cursor = res.nextCursor;
  } while (cursor && out.length < max);
  return out;
}

/** @param {HTMLElement} el */
export async function renderTemplates(el) {
  forgetSchema();
  const [schema, ui] = await Promise.all([loadSchema(), loadUiSettings()]);
  const model = tasksModelOf(ui);
  const templateType = model?.templates ? entityType(schema, model.templates.type) : undefined;
  const itemType = model?.templates ? entityType(schema, model.templates.itemType) : undefined;
  const taskType = model ? entityType(schema, model.type) : undefined;
  const title = h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.templates")));
  if (!model?.templates || !templateType || !itemType || !taskType) {
    render(el, title, h("p", { class: "ct-muted" }, t("templateAdmin.off")));
    return;
  }
  const link = taskType.fields.find((f) => f.key === model.link);
  const forTypes = (link?.targets ?? link?.settings?.targets ?? []).map((k) => entityType(schema, k)).filter((x) => x !== undefined);
  // Steps are what the item's own step field links to (it may accept fewer types than the task's).
  const itemStep = model.step ? itemType.fields.find((f) => f.key === ITEM.step) : undefined;
  const stepType = entityType(schema, itemStep?.targets?.[0] ?? itemStep?.settings?.targets?.[0] ?? "");
  const [templates, items, stepRecords, projects] = await Promise.all([
    queryAll({ type: templateType.key, sort: [{ field: TEMPLATE.name, dir: "asc" }] }, MAX_TEMPLATES),
    queryAll({ type: itemType.key }, MAX_ITEMS),
    stepType ? queryAll({ type: stepType.key }, 2000) : Promise.resolve([]),
    queryAll({ type: "project" }, 1000),
  ]);
  const steps = stepType ? orderSteps(stepType, stepRecords) : [];
  const copied = copiedFields(itemType, taskType);
  const typeLabel = (/** @type {string} */ key) => entityType(schema, key)?.label ?? key;
  const projectName = (/** @type {Rec} */ p) => String(p.fields.name ?? p.fields.code ?? `#${p.id}`);
  const itemsOf = (/** @type {number} */ id) => items.filter((i) => Number(/** @type {any} */ (i.fields[ITEM.template])?.id) === id);
  const itemsCut = items.length >= MAX_ITEMS;
  // Editing and deleting read a template's own items, whatever the list above could hold.
  const itemsFor = (/** @type {number} */ id) => queryAll({ type: itemType.key, filter: { field: ITEM.template, op: "is", value: { type: templateType.key, id } } }, MAX_ITEMS);
  const reload = () => void renderTemplates(el).catch((e) => render(el, title, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))));
  const types = { template: templateType.key, item: itemType.key, step: stepType?.key ?? null };

  /** @param {Rec | null} template @param {string} forType */
  const edit = async (template, forType) => {
    const before = template ? draftOf(template, await itemsFor(template.id), copied, forType) : null;
    const draft = before ? structuredClone(before) : draftOf(null, [], copied, forType);
    const editor = itemsEditor(draft, steps, copied, schema);
    const saved = await openForm({
      title: template ? t("templateAdmin.edit", { name: draft.name }) : t("templateAdmin.new"),
      fields: [
        { key: "name", label: t("templateAdmin.name"), type: "text", required: true, value: draft.name },
        // The template's own type stays offered, even when the task no longer links to it.
        {
          key: "entityType",
          label: t("templateAdmin.for"),
          type: "select",
          value: draft.entityType,
          options: [...forTypes.map((x) => ({ value: x.key, label: x.label })), ...(draft.entityType && !forTypes.some((x) => x.key === draft.entityType) ? [{ value: draft.entityType, label: typeLabel(draft.entityType) }] : [])],
        },
        { key: "auto", label: t("templateAdmin.auto"), type: "checkbox", value: draft.auto },
        { key: "projects", label: t("templateAdmin.projects"), type: "checks", value: draft.projects.map(String), options: projects.map((p) => ({ value: String(p.id), label: projectName(p) })) },
        { key: "condition", label: t("templateAdmin.condition"), type: "textarea", code: true, value: draft.condition, hint: t("templateAdmin.conditionHint") },
        { key: "items", label: t("templateAdmin.items"), type: "custom", wide: true, element: editor.element, read: () => null },
      ],
      submit: async (values) => {
        draft.name = String(values.name ?? "");
        draft.entityType = String(values.entityType || forType);
        draft.auto = Boolean(values.auto);
        // Projects the list could not show stay as they were.
        const unlisted = draft.projects.filter((id) => !projects.some((p) => p.id === id));
        draft.projects = [.../** @type {string[]} */ (values.projects ?? []).map(Number), ...unlisted];
        draft.condition = String(values.condition ?? "");
        const problems = draftProblems(draft);
        if (problems.length) throw new FormError(problems.map((p) => t(p.key, p.params)).join(" "));
        await api("POST", "/batch", { ops: draftOps(draft, before, types) });
      },
    });
    if (saved) reload();
  };

  /** @param {Rec} template */
  const remove = (template) =>
    void confirmAction(t("templateAdmin.delete"), t("templateAdmin.deleteText", { name: String(template.fields[TEMPLATE.name] ?? "") }), t("templateAdmin.deleteSubmit"), async () => {
      const own = await itemsFor(template.id);
      const ops = [...own.map((i) => ({ op: "delete", type: itemType.key, id: i.id, version: i.version })), { op: "delete", type: templateType.key, id: template.id, version: template.version }];
      await api("POST", "/batch", { ops });
    }).then((done) => done && reload());

  const add = (/** @type {Event} */ e) => {
    if (!forTypes.length) return;
    if (forTypes.length === 1 && forTypes[0]) void edit(null, forTypes[0].key);
    else void openMenu({ anchor: /** @type {Element} */ (e.currentTarget), items: forTypes.map((x) => ({ label: x.label, onSelect: () => void edit(null, x.key) })) });
  };

  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.templates")), h("span", { class: "ct-admin__actions" }, h("button", { type: "button", class: "ct-button ct-button--primary", onclick: add, disabled: !forTypes.length, title: forTypes.length ? "" : t("templateAdmin.noTypes") }, t("templateAdmin.new")))),
    h("p", { class: "ct-muted" }, t("templateAdmin.intro")),
    templates.length === 0 ? h("p", { class: "ct-muted" }, t("templateAdmin.none")) : null,
    templates.length >= MAX_TEMPLATES ? h("p", { class: "ct-muted" }, t("templates.cut", { max: MAX_TEMPLATES })) : null,
    itemsCut ? h("p", { class: "ct-muted" }, t("templateAdmin.itemsCut", { max: MAX_ITEMS })) : null,
    h(
      "ul",
      { class: "ct-list ct-templates" },
      templates.map((tpl) => {
        const list = draftOf(tpl, itemsOf(tpl.id), [], "").items;
        const ids = draftOf(tpl, [], [], "").projects;
        const forKey = String(tpl.fields[TEMPLATE.entityType] ?? "");
        return h(
          "li",
          { class: "ct-list__item ct-templates__row" },
          h(
            "div",
            { class: "ct-templates__main" },
            h("strong", {}, String(tpl.fields[TEMPLATE.name] ?? `#${tpl.id}`)),
            h("span", { class: "ct-muted" }, t("templateAdmin.forType", { type: typeLabel(forKey) })),
            tpl.fields[TEMPLATE.auto] === true ? h("span", { class: "ct-badge" }, t("templates.auto")) : null,
            h("div", { class: "ct-muted ct-templates__items" }, list.length ? list.map((i) => i.name).join(" · ") : t("templateAdmin.noItems")),
            h("div", { class: "ct-muted ct-templates__projects" }, ids.length ? ids.map((id) => projects.find((p) => p.id === id)).filter((p) => p !== undefined).map(projectName).join(", ") : t("templateAdmin.allProjects")),
          ),
          h("span", { class: "ct-admin__actions" }, button(t("templateAdmin.editButton"), () => void edit(tpl, forKey)), button(t("templateAdmin.deleteButton"), () => remove(tpl), "ct-button--danger")),
        );
      }),
    ),
  );
}

/**
 * The items of a draft as an editable list: name, step, the copied fields, the items each waits for, order, remove.
 * It changes `draft.items` in place.
 * @param {Draft} draft
 * @param {import("../lib/step-columns.js").Step[]} steps
 * @param {Field[]} copied
 * @param {import("../lib/schema.js").Schema} schema
 */
function itemsEditor(draft, steps, copied, schema) {
  const list = h("ol", { class: "ct-template-items" });
  const element = h("div", { class: "ct-template-items__box" }, list);
  let next = 0;
  /** @param {string[]} names */
  const afterLabel = (names) => (names.length ? t("templateAdmin.afterList", { items: names.join(", ") }) : t("templateAdmin.afterNone"));
  const afterLabels = () => {
    for (const b of list.querySelectorAll(".ct-template-items__after")) {
      const item = draft.items.find((x) => x.key === /** @type {HTMLElement} */ (b).dataset.item);
      if (item) b.textContent = afterLabel(draft.items.filter((x) => item.upstream.includes(x.key)).map((x) => x.name || t("templateAdmin.unnamed")));
    }
  };
  const draw = () => {
    render(
      list,
      draft.items.map((item, i) => {
        const after = draft.items.filter((x) => item.upstream.includes(x.key)).map((x) => x.name || t("templateAdmin.unnamed"));
        return h(
          "li",
          { class: "ct-template-items__row" },
          h("span", { class: "ct-num ct-muted ct-template-items__n" }, String(i + 1)),
          h("input", {
            class: "ct-input",
            "aria-label": t("templateAdmin.itemName"),
            placeholder: t("templateAdmin.itemName"),
            value: item.name,
            oninput: (e) => {
              item.name = /** @type {HTMLInputElement} */ (e.target).value;
              // The "after" buttons that name it follow as it is typed (redrawing the list would lose the next click).
              afterLabels();
            },
          }),
          steps.length
            ? h(
                "select",
                { class: "ct-input", "aria-label": t("templateAdmin.step"), onchange: (e) => (item.step = Number(/** @type {HTMLSelectElement} */ (e.target).value) || null) },
                h("option", { value: "", selected: item.step === null }, t("templateAdmin.noStep")),
                steps.map((s) => h("option", { value: String(s.id), selected: s.id === item.step }, s.label)),
                // A step the list does not hold is kept and shown.
                item.step !== null && !steps.some((s) => s.id === item.step) ? h("option", { value: String(item.step), selected: true }, `#${item.step}`) : null,
              )
            : null,
          copied.map((f) => extraInput(f, item, schema)),
          h(
            "button",
            {
              type: "button",
              class: "ct-button ct-template-items__after",
              "data-item": item.key,
              title: t("templateAdmin.afterHint"),
              disabled: draft.items.length < 2,
              onclick: (e) =>
                void openMenu({
                  anchor: /** @type {Element} */ (e.currentTarget),
                  onClose: draw,
                  items: [
                    { heading: t("templateAdmin.after") },
                    ...draft.items
                      .filter((x) => x !== item)
                      .map((x) => ({
                        label: x.name || t("templateAdmin.unnamed"),
                        checked: item.upstream.includes(x.key),
                        keepOpen: true,
                        onSelect: () => (item.upstream = item.upstream.includes(x.key) ? item.upstream.filter((k) => k !== x.key) : [...item.upstream, x.key]),
                      })),
                  ],
                }),
            },
            afterLabel(after),
          ),
          // Hidden while the list is searched: a move would pass rows that are not shown (admin-list-search.js).
          reorder(iconButton({ icon: "arrow-up", label: t("admin.navUp"), onclick: () => move(i, -1) })),
          reorder(iconButton({ icon: "arrow-down", label: t("admin.navDown"), onclick: () => move(i, 1) })),
          iconButton({
            icon: "trash",
            label: t("templateAdmin.removeItem"),
            onclick: () => {
              draft.items = draft.items.filter((x) => x !== item);
              for (const x of draft.items) x.upstream = x.upstream.filter((k) => k !== item.key);
              draw();
            },
          }),
        );
      }),
      h(
        "li",
        {},
        button(t("templateAdmin.addItem"), () => {
          draft.items.push({ key: `n${next++}`, id: null, version: null, name: "", step: null, upstream: [], extra: Object.fromEntries(copied.map((c) => [c.key, null])) });
          draw();
          const rows = list.querySelectorAll(".ct-template-items__row");
          /** @type {HTMLInputElement | null} */ (rows[rows.length - 1]?.querySelector("input") ?? null)?.focus();
        }),
      ),
    );
  };
  /** @param {number} i @param {number} by */
  const move = (i, by) => {
    const j = i + by;
    if (j < 0 || j >= draft.items.length) return;
    const items = [...draft.items];
    [items[i], items[j]] = [/** @type {DraftItem} */ (items[j]), /** @type {DraftItem} */ (items[i])];
    draft.items = items;
    draw();
  };
  draw();
  return { element };
}

/**
 * An input for a field the item carries over to its task (a number, a choice, text, a checkbox, a date).
 * @param {Field} f
 * @param {DraftItem} item
 * @param {import("../lib/schema.js").Schema} schema
 */
function extraInput(f, item, schema) {
  const value = item.extra[f.key];
  const set = (/** @type {unknown} */ v) => (item.extra[f.key] = v);
  if (f.type === "enum")
    return h(
      "select",
      { class: "ct-input", "aria-label": f.label, title: f.label, onchange: (e) => set(/** @type {HTMLSelectElement} */ (e.target).value || null) },
      h("option", { value: "", selected: value === null }, t("templateAdmin.fieldEmpty", { field: f.label })),
      choicesOf(schema, f).map((c) => h("option", { value: c.key, selected: c.key === value }, t("templateAdmin.fieldValue", { field: f.label, value: c.label ?? c.key }))),
    );
  if (f.type === "checkbox") return h("label", { class: "ct-check" }, h("input", { type: "checkbox", checked: value === true, onchange: (e) => set(/** @type {HTMLInputElement} */ (e.target).checked) }), f.label);
  const numeric = ["number", "percent", "currency"].includes(f.type);
  // A duration is typed as people write it ("1h 30m"; lib/duration.js); text it cannot read is kept as typed, so the
  // save says the value is wrong rather than storing a silent 0.
  const duration = f.type === "duration";
  return h("input", {
    class: "ct-input ct-template-items__extra",
    type: numeric ? "number" : f.type === "date" ? "date" : "text",
    "aria-label": f.label,
    placeholder: f.label,
    title: duration ? `${f.label} (${t("field.durationHint")})` : f.label,
    value: value === null || value === undefined ? null : duration && typeof value === "number" ? durationText(value) : String(value),
    oninput: (e) => {
      const raw = /** @type {HTMLInputElement} */ (e.target).value;
      set(raw.trim() === "" ? null : numeric ? Number(raw) : duration ? (readDuration(raw) ?? raw) : raw);
    },
  });
}

/**
 * Marks a move button, which the list search hides while a list is searched (admin-list-search.js).
 * @template {HTMLElement} T
 * @param {T} el
 * @returns {T}
 */
function reorder(el) {
  el.dataset.reorder = "";
  return el;
}
