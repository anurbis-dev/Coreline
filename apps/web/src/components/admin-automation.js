// Admin panel, automation rules (ADR-0087): the list (order, on / off, broken, errors of the last day), the editor
// (subject type, triggers, the condition in the filter builder, actions), "Test on a record" beside it, and the last
// runs of a rule. Rules are checked and run on the server; the editor offers what the schema allows and shows the
// server's refusal, which points into the rule.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import {
  conditionText,
  copySources,
  editableAsForm,
  atPointer,
  caretLines,
  formulaErrors,
  formulaTargetError,
  emptyDefinition,
  keyFromName,
  linkPaths,
  moved,
  relatedLinks,
  ruleSummary,
  takesAdd,
  targetType,
  valueFor,
  valueMode,
  valueModes,
  writableFields,
} from "../lib/automation.js";
import { h, render } from "../lib/dom.js";
import { durationText, readDuration } from "../lib/duration.js";
import { checkInBrowser, lineColumn } from "../lib/formula-editor.js";
import { formatDateTime } from "../lib/format.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import { recordHref } from "../lib/record-paths.js";
import { choicesOf, entityType, forgetSchema, loadSchema } from "../lib/schema.js";
import { button, reload } from "./admin-schema.js";
import { loadProjects } from "./admin-projects.js";
import { editFilter } from "./ct-filter-dialog.js";

/**
 * @typedef {import("../lib/automation.js").Rule} Rule
 * @typedef {import("../lib/automation.js").Definition} Definition
 * @typedef {import("../lib/automation.js").Trigger} Trigger
 * @typedef {import("../lib/automation.js").Action} Action
 * @typedef {import("../lib/automation.js").Target} Target
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {{ id: number, rule: string, tx: number | null, at: string, subject: { type: string, id: number }, round: number,
 *   outcome: "changed" | "error", changes: number, actor: number | null, message: string }} Run
 * @typedef {{ round: number, rule: { id: number, key: string, name: string }, subject: { type: string, id: number }, matched: boolean,
 *   changes: { type: string, id: number, field: string, before: unknown, after: unknown }[], error?: string }} TraceEntry
 * @typedef {{ found: boolean, matched: boolean, changed: number, trace: TraceEntry[], failed: { rule: { key: string, name: string }, message: string }[] }} TestResult
 * @typedef {import("../lib/automation.js").FormulaProblem} FormulaProblem
 */

/**
 * @param {HTMLElement} el
 * @param {string} [message] the outcome of the last action, or why it failed
 */
export async function renderAutomation(el, message = "") {
  // The schema fresh: rules name fields an administrator may have just added.
  forgetSchema();
  /** @type {[Schema, { rules: Rule[] }]} */
  let loaded;
  try {
    loaded = await Promise.all([loadSchema(), /** @type {Promise<{ rules: Rule[] }>} */ (api("GET", "/automation/rules"))]);
  } catch (e) {
    render(el, h("h2", { class: "ct-section-title" }, t("admin.automation")), h("p", { class: "ct-form__error", role: "alert" }, errorText(e)), button(t("record.retry"), () => reload(el, () => renderAutomation(el, message))));
    return;
  }
  const [schema, data] = loaded;
  const redraw = (/** @type {string} */ text = "") => reload(el, () => renderAutomation(el, text));
  const keys = data.rules.map((r) => r.key);
  const fail = (/** @type {unknown} */ e) => redraw(errorText(e));
  const move = (/** @type {string} */ key, /** @type {-1 | 1} */ by) => {
    const next = moved(keys, key, by);
    if (next) void api("PUT", "/automation/order", { keys: next }).then(() => redraw(), fail);
  };
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.automation")),
      h("div", { class: "ct-admin__actions" }, button(t("automation.add"), () => void editRule(schema, null).then((ok) => ok && redraw(t("automation.saved"))), "ct-button--primary")),
    ),
    h("p", { class: "ct-muted" }, t("automation.intro")),
    message ? h("p", { role: "status" }, message) : null,
    data.rules.length === 0 ? h("p", { class: "ct-muted" }, t("automation.none")) : null,
    h(
      "ol",
      { class: "ct-list ct-automation__list" },
      data.rules.map((rule, index) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, rule.name),
            h("code", { class: "ct-muted" }, rule.key),
            h(
              "span",
              { class: "ct-admin__flags" },
              h("span", { class: "ct-badge" }, entityType(schema, rule.type)?.label ?? rule.type),
              rule.enabled ? null : h("span", { class: "ct-badge" }, t("automation.off")),
              rule.broken ? h("span", { class: "ct-badge ct-badge--danger" }, t("automation.broken")) : null,
              rule.errors24h
                ? h(
                    "button",
                    { type: "button", class: "ct-badge ct-badge--danger ct-automation__errors", onclick: () => void showRuns(schema, rule, true) },
                    t("automation.errors24h", { count: rule.errors24h }),
                  )
                : null,
            ),
            h("span", { class: "ct-muted ct-admin__choices" }, ruleSummary(schema, rule)),
            rule.broken ? h("span", { class: "ct-admin__choices ct-automation__broken", role: "note" }, t("automation.brokenWhy", { reason: rule.broken })) : null,
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.edit"), () => void editRule(schema, rule).then((ok) => ok && redraw(t("automation.saved")))),
            button(rule.enabled ? t("automation.disable") : t("automation.enable"), () =>
              void api("PATCH", `/automation/rules/${rule.key}`, { version: rule.version, enabled: !rule.enabled }).then(() => redraw(), fail),
            ),
            button(t("automation.runs"), () => void showRuns(schema, rule, false)),
            h("button", { type: "button", class: "ct-button ct-button--quiet", "aria-label": t("automation.moveUp", { name: rule.name }), disabled: index === 0, onclick: () => move(rule.key, -1) }, "↑"),
            h("button", { type: "button", class: "ct-button ct-button--quiet", "aria-label": t("automation.moveDown", { name: rule.name }), disabled: index === keys.length - 1, onclick: () => move(rule.key, 1) }, "↓"),
            button(t("automation.delete"), () =>
              void confirmAction(t("automation.deleteTitle", { name: rule.name }), t("automation.deleteText"), t("automation.delete"), () => api("DELETE", `/automation/rules/${rule.key}`)).then(
                (ok) => ok && redraw(t("automation.deleted", { name: rule.name })),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

// --- The editor ----------------------------------------------------------------------------------

/**
 * Opens the editor; resolves true once saved.
 * @param {Schema} schema
 * @param {Rule | null} rule
 * @returns {Promise<boolean>}
 */
async function editRule(schema, rule) {
  const projects = await loadProjects().catch(() => []);
  const editor = ruleEditor(schema, rule, projects);
  const tester = testPanel(schema, rule, editor);
  const start = JSON.stringify(editor.peek());
  return openForm({
    keepEdits: { dirty: () => JSON.stringify(editor.peek()) !== start },
    title: rule ? t("automation.editTitle", { name: rule.name }) : t("automation.addTitle"),
    columns: false,
    aside: tester,
    fields: [
      { key: "name", label: t("automation.name"), type: "text", required: true, value: rule?.name ?? "", placeholder: t("automation.namePlaceholder") },
      rule
        ? { key: "key", label: t("automation.key"), type: "text", value: rule.key, disabled: true, code: true }
        : { key: "key", label: t("automation.key"), type: "text", value: "", code: true, hint: t("automation.keyHint") },
      { key: "description", label: t("automation.description"), type: "textarea", value: rule?.description ?? "" },
      { key: "enabled", label: t("automation.enabled"), type: "checkbox", value: rule?.enabled ?? true },
      { key: "rule", label: t("automation.rule"), type: "rows", element: editor.element, read: () => editor.read() },
    ],
    submitLabel: t("form.save"),
    submit: async (v) => {
      const { type, definition } = /** @type {{ type: string, definition: Definition }} */ (v.rule);
      const name = String(v.name).trim();
      try {
        if (rule) {
          await api("PATCH", `/automation/rules/${rule.key}`, { version: rule.version, name, description: String(v.description), enabled: Boolean(v.enabled), type, definition });
        } else {
          const key = String(v.key).trim() || keyFromName(name);
          if (!key) throw new FormError(t("automation.keyNeeded"));
          await api("POST", "/automation/rules", { key, name, description: String(v.description), enabled: Boolean(v.enabled), type, definition });
        }
      } catch (e) {
        // A refused formula is also shown under the formula, at its place (ADR-0093, step 5).
        editor.showErrors(e instanceof ApiError ? e.details?.errors : null);
        throw e;
      }
    },
  });
}

/**
 * The rule itself: subject type, triggers, condition, actions and projects, or the definition as JSON.
 * @param {Schema} schema
 * @param {Rule | null} rule
 * @param {{ id: number, name: string }[]} projects
 * @returns {{ element: HTMLElement, read: () => { type: string, definition: Definition }, peek: () => unknown, showErrors: (errors: unknown) => void }}
 */
function ruleEditor(schema, rule, projects) {
  const state = {
    type: rule?.type ?? schema.entityTypes.find((x) => x.key !== "project")?.key ?? schema.entityTypes[0]?.key ?? "",
    definition: /** @type {Definition} */ (structuredClone(rule?.definition ?? emptyDefinition())),
    json: rule ? !editableAsForm(rule.definition) : false,
  };
  const box = h("div", { class: "ct-form__rows ct-automation__editor" });
  /**
   * The server's formula errors from the last save (ADR-0093, step 5), by the JSON pointer of the formula they belong
   * to, shown under that formula while it is unchanged.
   * @type {Map<string, { source: string, list: FormulaProblem[] }>}
   */
  const formulaProblems = new Map();
  const jsonArea = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-form__textarea ct-form__textarea--code ct-automation__json", spellcheck: "false", "aria-label": t("automation.json") }));
  const jsonError = h("p", { class: "ct-form__error", role: "alert" });

  /** Reads the JSON box into the state; false (with the reason shown) when it does not parse. */
  const takeJson = () => {
    try {
      const parsed = JSON.parse(jsonArea.value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("automation.jsonObject"));
      state.definition = parsed;
      jsonError.textContent = "";
      return true;
    } catch (e) {
      jsonError.textContent = t("automation.jsonInvalid", { reason: e instanceof Error ? e.message : String(e) });
      return false;
    }
  };

  const draw = () => {
    const typeSelect = h(
      "select",
      {
        class: "ct-input",
        id: "ct-automation-type",
        disabled: Boolean(rule),
        onchange: (e) => {
          state.type = /** @type {HTMLSelectElement} */ (e.target).value;
          // Triggers, conditions and actions name the old type's fields: a new type starts over.
          state.definition = emptyDefinition();
          draw();
        },
      },
      schema.entityTypes.map((x) => h("option", { value: x.key, selected: x.key === state.type }, x.label)),
    );
    const modeButton = button(state.json ? t("automation.asForm") : t("automation.asJson"), () => {
      if (state.json) {
        if (!takeJson()) return;
        if (!editableAsForm(state.definition)) {
          jsonError.textContent = t("automation.jsonOnly");
          return;
        }
      }
      state.json = !state.json;
      try {
        draw();
      } catch {
        // A definition the form cannot draw after all: back to the JSON as typed.
        state.json = true;
        draw();
        jsonError.textContent = t("automation.jsonOnly");
      }
    }, "ct-button--quiet");
    if (state.json) jsonArea.value = JSON.stringify(state.definition, null, 2);
    render(
      box,
      h(
        "div",
        { class: "ct-form__field" },
        h("label", { class: "ct-label", for: "ct-automation-type" }, t("automation.subject")),
        h("div", { class: "ct-automation__inline" }, typeSelect, modeButton),
      ),
      rule ? h("p", { class: "ct-form__hint ct-muted" }, t("automation.typeFixed")) : null,
      state.json
        ? h("div", { class: "ct-automation__part" }, h("p", { class: "ct-muted" }, t("automation.jsonHint")), jsonArea, jsonError)
        : [triggersPart(), conditionPart(), actionsPart(), projectsPart()],
    );
  };

  /** @param {string} title @param {(import("../lib/dom.js").Child | import("../lib/dom.js").Child[])[]} children */
  const part = (title, children) => h("fieldset", { class: "ct-form__section ct-automation__part" }, h("legend", { class: "ct-form__section-title" }, title), ...children);

  /**
   * A compact multiple choice of fields: "Any field" until some are chosen.
   * @param {Field[]} fields
   * @param {string[] | undefined} chosen
   * @param {(keys: string[]) => void} set
   */
  const fieldPicker = (fields, chosen, set) => {
    const picked = new Set(chosen ?? []);
    const summary = h("summary", {}, picked.size ? fields.filter((f) => picked.has(f.key)).map((f) => f.label).join(", ") : t("automation.anyField"));
    return h(
      "details",
      { class: "ct-automation__picker" },
      summary,
      h(
        "div",
        { class: "ct-automation__checks" },
        fields.map((f) =>
          h(
            "label",
            { class: "ct-check" },
            h("input", {
              type: "checkbox",
              checked: picked.has(f.key),
              onchange: (e) => {
                if (/** @type {HTMLInputElement} */ (e.target).checked) picked.add(f.key);
                else picked.delete(f.key);
                set([...picked]);
                summary.textContent = picked.size ? fields.filter((x) => picked.has(x.key)).map((x) => x.label).join(", ") : t("automation.anyField");
              },
            }),
            f.label,
          ),
        ),
      ),
    );
  };

  const removeButton = (/** @type {string} */ label, /** @type {() => void} */ onclick) =>
    h("button", { type: "button", class: "ct-button ct-button--quiet ct-filter__remove", "aria-label": label, onclick }, "✕");

  const triggersPart = () => {
    const d = state.definition;
    const own = (entityType(schema, state.type)?.fields ?? []).filter((f) => !f.computed);
    const related = relatedLinks(schema, state.type);
    return part(t("automation.triggers"), [
      h("p", { class: "ct-form__hint ct-muted" }, t("automation.triggersHint")),
      d.triggers.map((tr, i) => {
        const kind = h(
          "select",
          {
            class: "ct-input",
            "aria-label": t("automation.triggerKind"),
            onchange: (e) => {
              const on = /** @type {HTMLSelectElement} */ (e.target).value;
              d.triggers[i] = on === "related" ? { on: "related", via: related[0]?.value ?? "" } : /** @type {Trigger} */ ({ on });
              draw();
            },
          },
          h("option", { value: "create", selected: tr.on === "create" }, t("automation.onCreate")),
          h("option", { value: "update", selected: tr.on === "update" }, t("automation.onUpdate")),
          related.length || tr.on === "related" ? h("option", { value: "related", selected: tr.on === "related" }, t("automation.onRelated")) : null,
        );
        /** @type {import("../lib/dom.js").Child} */
        let detail = null;
        if (tr.on === "update") detail = fieldPicker(own, tr.fields, (keys) => (keys.length ? (tr.fields = keys) : delete tr.fields));
        if (tr.on === "related") {
          const via = related.find((r) => r.value === tr.via);
          detail = h(
            "div",
            { class: "ct-automation__inline" },
            h(
              "select",
              {
                class: "ct-input",
                "aria-label": t("automation.relatedVia"),
                onchange: (e) => {
                  tr.via = /** @type {HTMLSelectElement} */ (e.target).value;
                  delete tr.fields;
                  draw();
                },
              },
              related.map((r) => h("option", { value: r.value, selected: r.value === tr.via }, r.label)),
            ),
            via ? fieldPicker((entityType(schema, via.type)?.fields ?? []).filter((f) => !f.computed), tr.fields, (keys) => (keys.length ? (tr.fields = keys) : delete tr.fields)) : null,
          );
        }
        return h(
          "div",
          { class: "ct-automation__row" },
          kind,
          detail,
          d.triggers.length > 1
            ? removeButton(t("automation.removeTrigger"), () => {
                d.triggers.splice(i, 1);
                draw();
              })
            : null,
        );
      }),
      button(t("automation.addTrigger"), () => {
        d.triggers.push({ on: "create" });
        draw();
      }, "ct-button--quiet"),
    ]);
  };

  const conditionPart = () => {
    const d = state.definition;
    const type = entityType(schema, state.type);
    return part(t("automation.condition"), [
      h("p", { class: "ct-form__hint ct-muted" }, d.condition ? t("automation.conditionSet") : t("automation.conditionNone")),
      d.condition ? h("p", { class: "ct-automation__filter" }, conditionText(schema, state.type, d.condition, (f) => choicesOf(schema, f))) : null,
      h(
        "div",
        { class: "ct-automation__inline" },
        type
          ? button(d.condition ? t("automation.editCondition") : t("automation.addCondition"), async () => {
              const next = await editFilter({ schema, type, filter: d.condition, related: true });
              if (next === undefined) return;
              d.condition = next;
              draw();
            })
          : null,
        d.condition
          ? button(t("automation.clearCondition"), () => {
              d.condition = null;
              draw();
            }, "ct-button--quiet")
          : null,
      ),
    ]);
  };

  const actionsPart = () => {
    const d = state.definition;
    const paths = linkPaths(schema, state.type);
    const related = relatedLinks(schema, state.type);
    /** @param {Target} target */
    const targetValue = (target) => (target === "self" ? "self" : "link" in target ? `link:${target.link}` : `related:${target.related}`);
    return part(t("automation.actions"), [
      h("p", { class: "ct-form__hint ct-muted" }, t("automation.actionsHint")),
      d.actions.map((action, i) => {
        const to = targetType(schema, state.type, action.target);
        const toType = to ? entityType(schema, to) : undefined;
        const fields = writableFields(toType);
        const select = h(
          "select",
          {
            class: "ct-input",
            "aria-label": t("automation.target"),
            onchange: (e) => {
              const v = /** @type {HTMLSelectElement} */ (e.target).value;
              const [kind, rest = ""] = [v.slice(0, v.indexOf(":") < 0 ? v.length : v.indexOf(":")), v.slice(v.indexOf(":") + 1)];
              action.target = kind === "self" ? "self" : kind === "link" ? { link: rest } : { related: rest };
              // The fields belong to the old target's type.
              action.set = {};
              delete action.compute;
              draw();
            },
          },
          h("option", { value: "self", selected: action.target === "self" }, t("automation.targetSelf")),
          paths.length ? h("optgroup", { label: t("automation.targetLink") }, paths.map((p) => h("option", { value: `link:${p.value}`, selected: targetValue(action.target) === `link:${p.value}` }, p.label))) : null,
          related.length
            ? h("optgroup", { label: t("automation.targetRelated") }, related.map((r) => h("option", { value: `related:${r.value}`, selected: targetValue(action.target) === `related:${r.value}` }, r.label)))
            : null,
        );
        const target = action.target;
        const relatedWhere =
          typeof target === "object" && "related" in target && toType
            ? h(
                "div",
                { class: "ct-automation__inline" },
                button(target.where ? t("automation.onlyMatchingSet") : t("automation.onlyMatching"), async () => {
                  const next = await editFilter({ schema, type: toType, filter: target.where ?? null, related: true });
                  if (next === undefined) return;
                  if (next === null) delete target.where;
                  else target.where = next;
                  draw();
                }, "ct-button--quiet"),
              )
            : null;
        const set = (action.set ??= {});
        const compute = action.compute ?? {};
        const used = [...Object.keys(set), ...Object.keys(compute)];
        const free = fields.filter((f) => !used.includes(f.key));
        return h(
          "div",
          { class: "ct-automation__action" },
          h(
            "div",
            { class: "ct-automation__row" },
            h("span", { class: "ct-label" }, t("automation.actionN", { n: i + 1 })),
            select,
            d.actions.length > 1
              ? removeButton(t("automation.removeAction"), () => {
                  d.actions.splice(i, 1);
                  draw();
                })
              : null,
          ),
          relatedWhere,
          used.map((key) => {
            const field = fields.find((f) => f.key === key);
            return field ? valueRow(action, field) : h("div", { class: "ct-automation__row" }, h("code", {}, key), removeButton(t("automation.removeField"), () => {
              delete set[key];
              if (action.compute) delete action.compute[key];
              draw();
            }));
          }),
          free.length
            ? h(
                "select",
                {
                  class: "ct-input ct-automation__add",
                  "aria-label": t("automation.addField"),
                  onchange: (e) => {
                    const key = /** @type {HTMLSelectElement} */ (e.target).value;
                    if (!key) return;
                    set[key] = "";
                    draw();
                  },
                },
                h("option", { value: "" }, t("automation.addField")),
                free.map((f) => h("option", { value: f.key }, f.label)),
              )
            : null,
        );
      }),
      d.actions.length < 10
        ? button(t("automation.addAction"), () => {
            d.actions.push({ target: "self", set: {} });
            draw();
          }, "ct-button--quiet")
        : null,
    ]);
  };

  /**
   * One field of an action: how its value is written (a value, today / now / me, a copy, added to, cleared) and the
   * value itself.
   * @param {Action} action
   * @param {Field} field
   */
  const valueRow = (action, field) => {
    const set = /** @type {Record<string, any>} */ (action.set);
    const computing = Boolean(action.compute && field.key in action.compute);
    const mode = computing ? "add" : valueMode(set[field.key]);
    const modes = [...valueModes(field), ...(takesAdd(field) ? ["add"] : [])];
    const sources = copySources(schema, state.type, field);
    const modeSelect = h(
      "select",
      {
        class: "ct-input",
        "aria-label": t("automation.valueMode", { field: field.label }),
        onchange: (e) => {
          const next = /** @type {HTMLSelectElement} */ (e.target).value;
          if (action.compute) delete action.compute[field.key];
          if (action.compute && !Object.keys(action.compute).length) delete action.compute;
          if (next === "add") {
            delete set[field.key];
            action.compute = { ...action.compute, [field.key]: { add: field.type === "duration" ? 60 : 1 } };
          } else set[field.key] = valueFor(/** @type {any} */ (next), next === "copy" ? (sources[0]?.value ?? "") : "");
          draw();
        },
      },
      modes.map((m) => h("option", { value: m, selected: m === mode }, t(`automation.mode.${m}`))),
    );
    return h(
      "div",
      { class: "ct-automation__row ct-automation__value" },
      h("span", { class: "ct-automation__field" }, field.label),
      modeSelect,
      mode === "value" ? literalInput(field, set[field.key], (v) => (set[field.key] = v)) : null,
      mode === "copy" ? copyInput(field, set[field.key], sources, (v) => (set[field.key] = v)) : null,
      mode === "formula" ? formulaInput(field, set[field.key], `/actions/${state.definition.actions.indexOf(action)}/set/${field.key.replace(/~/g, "~0").replace(/\//g, "~1")}/formula`, (v) => (set[field.key] = v)) : null,
      mode === "add" && field.type === "duration"
        ? durationInput({ class: "ct-input ct-filter__number", "aria-label": t("automation.addBy", { field: field.label }) }, action.compute?.[field.key]?.add ?? 60, (n) => {
            if (action.compute) action.compute[field.key] = { add: n ?? 0 };
          })
        : mode === "add"
        ? withUnit(h("input", {
            class: "ct-input ct-filter__number",
            type: "number",
            step: "any",
            "aria-label": t("automation.addBy", { field: field.label }),
            value: String(action.compute?.[field.key]?.add ?? 1),
            oninput: (e) => {
              const n = Number(/** @type {HTMLInputElement} */ (e.target).value);
              if (action.compute) action.compute[field.key] = { add: Number.isFinite(n) ? n : 0 };
            },
          }), shiftUnit(field))
        : null,
      removeButton(t("automation.removeField"), () => {
        delete set[field.key];
        if (action.compute) {
          delete action.compute[field.key];
          if (!Object.keys(action.compute).length) delete action.compute;
        }
        draw();
      }),
    );
  };

  /**
   * The box for a literal value, by the field's type; links and lists are typed as JSON.
   * @param {Field} field
   * @param {unknown} value
   * @param {(v: unknown) => void} set
   */
  const literalInput = (field, value, set) => {
    const label = t("automation.valueOf", { field: field.label });
    if (field.type === "status" || field.type === "enum") {
      return h(
        "select",
        { class: "ct-input", "aria-label": label, onchange: (e) => set(/** @type {HTMLSelectElement} */ (e.target).value) },
        h("option", { value: "", selected: value === "" }, "—"),
        choicesOf(schema, field).map((c) => h("option", { value: c.key, selected: c.key === value }, c.label ?? c.key)),
      );
    }
    if (field.type === "checkbox") {
      if (typeof value !== "boolean") set(false);
      return h("label", { class: "ct-check" }, h("input", { type: "checkbox", checked: value === true, onchange: (e) => set(/** @type {HTMLInputElement} */ (e.target).checked) }), t("automation.checked"));
    }
    if (field.type === "duration") {
      // Text the parser cannot read is kept as typed, so saving the rule says it is not a number (never a silent 0).
      return durationInput({ class: "ct-input", "aria-label": label }, value, (n, raw) => set(raw.trim() === "" ? "" : (n ?? raw)));
    }
    if (["number", "percent", "currency", "timecode"].includes(field.type)) {
      return withUnit(h("input", {
        class: "ct-input",
        type: "number",
        step: "any",
        "aria-label": label,
        value: typeof value === "number" ? String(value) : "",
        oninput: (e) => {
          const raw = /** @type {HTMLInputElement} */ (e.target).value;
          set(raw === "" ? "" : Number(raw));
        },
      }), unitOf(field));
    }
    if (field.type === "date" || field.type === "datetime") {
      return h("input", {
        class: "ct-input",
        type: field.type === "date" ? "date" : "datetime-local",
        "aria-label": label,
        value: typeof value === "string" ? (field.type === "date" ? value : localInput(value)) : "",
        oninput: (e) => {
          const raw = /** @type {HTMLInputElement} */ (e.target).value;
          set(field.type === "date" || raw === "" ? raw : new Date(raw).toISOString());
        },
      });
    }
    if (["text", "longtext", "url", "email", "color"].includes(field.type)) {
      return h("input", { class: "ct-input", type: "text", "aria-label": label, value: typeof value === "string" ? value : "", oninput: (e) => set(/** @type {HTMLInputElement} */ (e.target).value) });
    }
    // Links, lists and other structured values: JSON, checked by the server on save.
    const input = h("input", {
      class: "ct-input ct-input--code",
      type: "text",
      "aria-label": label,
      placeholder: field.type === "entity" ? '{"type":"…","id":1}' : "[…]",
      value: value === "" || value === undefined ? "" : JSON.stringify(value),
      oninput: (e) => {
        const raw = /** @type {HTMLInputElement} */ (e.target).value;
        try {
          set(raw === "" ? "" : JSON.parse(raw));
          input.removeAttribute("aria-invalid");
        } catch {
          input.setAttribute("aria-invalid", "true");
        }
      },
    });
    return input;
  };

  /**
   * @param {Field} field
   * @param {any} value
   * @param {{ value: string, label: string }[]} sources
   * @param {(v: unknown) => void} set
   */
  const copyInput = (field, value, sources, set) => {
    const current = { copy: String(value?.copy ?? ""), ...(typeof value?.add === "number" ? { add: value.add } : {}) };
    if (!sources.length) return h("span", { class: "ct-muted" }, t("automation.noCopySource"));
    return h(
      "div",
      { class: "ct-automation__inline" },
      h(
        "select",
        {
          class: "ct-input",
          "aria-label": t("automation.copyFrom", { field: field.label }),
          onchange: (e) => {
            current.copy = /** @type {HTMLSelectElement} */ (e.target).value;
            set({ ...current });
          },
        },
        sources.some((s) => s.value === current.copy) ? null : h("option", { value: current.copy, selected: true }, current.copy || "—"),
        sources.map((s) => h("option", { value: s.value, selected: s.value === current.copy }, s.label)),
      ),
      takesAdd(field) && field.type === "duration"
        ? durationInput({ class: "ct-input ct-filter__number", placeholder: t("automation.shift"), "aria-label": t("automation.shiftBy", { field: field.label }) }, current.add, (n) => {
            const next = /** @type {{ copy: string, add?: number }} */ ({ copy: current.copy });
            if (n !== null) next.add = n;
            Object.assign(current, next);
            if (!("add" in next)) delete (/** @type {any} */ (current)).add;
            set({ ...next });
          })
        : takesAdd(field)
        ? withUnit(h("input", {
            class: "ct-input ct-filter__number",
            type: "number",
            step: "any",
            placeholder: t("automation.shift"),
            "aria-label": t("automation.shiftBy", { field: field.label }),
            value: typeof current.add === "number" ? String(current.add) : "",
            oninput: (e) => {
              const raw = /** @type {HTMLInputElement} */ (e.target).value;
              const next = /** @type {{ copy: string, add?: number }} */ ({ copy: current.copy });
              if (raw !== "" && Number.isFinite(Number(raw))) next.add = Number(raw);
              Object.assign(current, next);
              if (!("add" in next)) delete (/** @type {any} */ (current)).add;
              set({ ...next });
            },
          }), shiftUnit(field))
        : null,
    );
  };

  /**
   * A formula on the record that triggered the rule (ADR-0093, step 5): the expression in a code box, checked as it is
   * typed by the shared checker in the browser (and the target's type), and the server's errors from the last save
   * while the formula is unchanged; each error names its line and column and shows the line with a caret.
   * @param {Field} field
   * @param {any} value
   * @param {string} pointer where the server reports this formula's errors
   * @param {(v: unknown) => void} set
   */
  const formulaInput = (field, value, pointer, set) => {
    const errorId = `ct-automation-formula-${pointer.replace(/[^a-z0-9]+/gi, "-")}`;
    const errors = h("div", { class: "ct-automation__formula-errors", id: errorId, role: "alert" });
    /** The errors of this formula: the save's while it is the formula saved, else the browser's own check. */
    const problemsOf = (/** @type {string} */ source) => {
      const saved = formulaProblems.get(pointer);
      if (saved && saved.source === source) return saved.list.map((p) => p.formula);
      if (!source.trim()) return [];
      const r = checkInBrowser(schema, state.type, null, source);
      if (!r.ok) return r.errors;
      const target = formulaTargetError(source, r.resultType, field);
      return target ? [target] : [];
    };
    const show = (/** @type {string} */ source) => {
      const list = problemsOf(source);
      render(
        errors,
        list.map((p) => {
          const { line, column } = lineColumn(source, p.at);
          return h(
            "div",
            { class: "ct-form__error" },
            h("p", {}, t("automation.formulaAt", { line, column, message: t(p.code, p.params) })),
            h("pre", { class: "ct-automation__caret", "aria-hidden": "true" }, caretLines(source, p)),
          );
        }),
      );
      if (list.length) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", errorId);
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    };
    const source = typeof value?.formula === "string" ? value.formula : "";
    // A text area, so a formula written with line breaks (CLI, JSON) keeps them.
    const input = /** @type {HTMLTextAreaElement} */ (
      h("textarea", {
        class: "ct-input ct-input--code ct-automation__formula-input",
        rows: Math.min(6, Math.max(1, source.split("\n").length)),
        spellcheck: "false",
        autocomplete: "off",
        "aria-label": t("automation.formulaFor", { field: field.label }),
        placeholder: t("automation.formulaPlaceholder"),
        oninput: (e) => {
          const next = /** @type {HTMLTextAreaElement} */ (e.target).value;
          set({ formula: next });
          show(next);
        },
      })
    );
    input.value = source;
    show(source);
    return h("div", { class: "ct-automation__formula" }, input, errors, h("p", { class: "ct-form__hint ct-muted" }, t("automation.formulaHint")));
  };

  const projectsPart = () => {
    const d = state.definition;
    if (!entityType(schema, state.type)?.projectScoped || !projects.length) return null;
    const chosen = new Set(d.projects ?? []);
    const summary = h("summary", {}, chosen.size ? projects.filter((p) => chosen.has(p.id)).map((p) => p.name).join(", ") : t("automation.allProjects"));
    return part(t("automation.projects"), [
      h(
        "details",
        { class: "ct-automation__picker" },
        summary,
        h(
          "div",
          { class: "ct-automation__checks" },
          projects.map((p) =>
            h(
              "label",
              { class: "ct-check" },
              h("input", {
                type: "checkbox",
                checked: chosen.has(p.id),
                onchange: (e) => {
                  if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(p.id);
                  else chosen.delete(p.id);
                  d.projects = chosen.size ? [...chosen] : null;
                  summary.textContent = chosen.size ? projects.filter((x) => chosen.has(x.id)).map((x) => x.name).join(", ") : t("automation.allProjects");
                },
              }),
              p.name,
            ),
          ),
        ),
      ),
    ]);
  };

  draw();
  return {
    element: box,
    read: () => {
      if (state.json && !takeJson()) throw new FormError(t("automation.fixJson"));
      return { type: state.type, definition: state.definition };
    },
    // The rule as it stands, JSON box included, for "discard your edits?".
    peek: () => [state.type, state.json ? jsonArea.value : state.definition],
    showErrors: (errors) => {
      const had = formulaProblems.size > 0;
      formulaProblems.clear();
      // Each problem is kept with the formula it is about: once that formula changes (edited, or another formula moved
      // to its place when an action was removed) the problem is no longer shown.
      for (const e of formulaErrors(errors)) {
        const value = /** @type {any} */ (atPointer(state.definition, e.at.replace(/\/formula$/, "")));
        const source = typeof value?.formula === "string" ? value.formula : null;
        if (source !== null) formulaProblems.set(e.at, { source, list: [...(formulaProblems.get(e.at)?.list ?? []), e] });
      }
      if ((had || formulaProblems.size) && !state.json) draw();
    },
  };
}

/**
 * A stored instant as a `datetime-local` value in the admin's own time zone (the input reads it back as local time).
 * @param {string} iso
 */
function localInput(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/**
 * The unit a number field stores, shown beside its box: seconds, frames, %, the currency.
 * @param {Field} field
 */
function unitOf(field) {
  if (field.type === "timecode") return t("automation.unit.frames");
  if (field.type === "percent") return "%";
  if (field.type === "currency") return field.settings?.currency ?? "";
  return "";
}

/**
 * @param {HTMLElement} input
 * @param {string} unit
 */
const withUnit = (input, unit) => (unit ? h("span", { class: "ct-automation__inline" }, input, h("span", { class: "ct-muted" }, unit)) : input);

/**
 * A box for a duration, typed as people write it ("1h 30m", "90m"; lib/duration.js) and shown the same way.
 * @param {{ class: string, "aria-label": string, placeholder?: string }} attrs
 * @param {unknown} value seconds
 * @param {(seconds: number | null, raw: string) => void} onValue null when the text is not a duration
 */
const durationInput = (attrs, value, onValue) =>
  h("input", {
    ...attrs,
    type: "text",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: attrs.placeholder ?? t("field.durationHint"),
    value: typeof value === "number" ? durationText(value) : typeof value === "string" ? value : "",
    oninput: (/** @type {Event} */ e) => {
      const raw = /** @type {HTMLInputElement} */ (e.target).value;
      onValue(readDuration(raw), raw);
    },
  });

/** A shift's unit: days on dates, else the field's own. @param {Field} field */
const shiftUnit = (field) => (field.type === "date" ? t("automation.unit.days") : unitOf(field));

// --- Test on a record ----------------------------------------------------------------------------

/**
 * "Test on a record": runs the rule as it stands in the editor, saved or not, on one record, with the whole cascade,
 * in a transaction the server rolls back. Nothing is written.
 * @param {Schema} schema
 * @param {Rule | null} rule
 * @param {{ read: () => { type: string, definition: Definition } }} editor
 */
function testPanel(schema, rule, editor) {
  const id = h("input", { class: "ct-input", type: "number", min: "1", step: "1", id: "ct-automation-test-id", inputmode: "numeric" });
  const out = h("div", { class: "ct-automation__result", "aria-live": "polite" }, h("p", { class: "ct-muted" }, t("automation.testIntro")));
  const run = h("button", { type: "button", class: "ct-button" }, t("automation.test"));
  run.addEventListener("click", async () => {
    const n = Number(/** @type {HTMLInputElement} */ (id).value);
    if (!Number.isSafeInteger(n) || n < 1) {
      render(out, h("p", { class: "ct-form__error", role: "alert" }, t("automation.testNeedsId")));
      return;
    }
    /** @type {{ type: string, definition: Definition }} */
    let current;
    try {
      current = editor.read();
    } catch (e) {
      render(out, h("p", { class: "ct-form__error", role: "alert" }, e instanceof Error ? e.message : String(e)));
      return;
    }
    run.disabled = true;
    render(out, h("p", { class: "ct-muted", role: "status" }, t("automation.testing")));
    try {
      const result = /** @type {TestResult} */ (
        await api("POST", "/automation/test", { id: n, ...(rule ? { key: rule.key } : {}), rule: { type: current.type, definition: current.definition, ...(rule ? { key: rule.key, name: rule.name } : {}) } })
      );
      render(out, testResult(schema, current.type, n, result));
    } catch (e) {
      render(out, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)));
    } finally {
      run.disabled = false;
    }
  });
  return h(
    "section",
    { class: "ct-automation__test", "aria-labelledby": "ct-automation-test-title" },
    h("h3", { class: "ct-automation__test-title", id: "ct-automation-test-title" }, t("automation.testTitle")),
    h("div", { class: "ct-automation__inline" }, h("label", { class: "ct-label", for: "ct-automation-test-id" }, t("automation.testId")), id, run),
    h("p", { class: "ct-form__hint ct-muted" }, t("automation.testNothingWritten")),
    out,
  );
}

/**
 * @param {Schema} schema
 * @param {string} type
 * @param {number} id
 * @param {TestResult} r
 */
function testResult(schema, type, id, r) {
  const label = entityType(schema, type)?.label ?? type;
  if (!r.found) return h("p", { role: "status" }, t("automation.testNotFound", { type: label, id }));
  const changes = r.trace.flatMap((e) => e.changes.map((c) => ({ ...c, rule: e.rule.name, round: e.round })));
  const show = (/** @type {unknown} */ v) => (v === null || v === undefined || v === "" ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));
  return h(
    "div",
    {},
    h("p", { role: "status", class: r.matched ? "ct-automation__matched" : "" }, r.matched ? t("automation.testMatched") : t("automation.testNotMatched")),
    changes.length
      ? h(
          "ul",
          { class: "ct-automation__changes" },
          changes.map((c) =>
            h(
              "li",
              {},
              h("span", { class: "ct-automation__subject" }, `${entityType(schema, c.type)?.label ?? c.type} ${c.id}`),
              " · ",
              entityType(schema, c.type)?.fields.find((f) => f.key === c.field)?.label ?? c.field,
              ": ",
              h("span", { class: "ct-muted" }, show(c.before)),
              " → ",
              h("strong", {}, show(c.after)),
              h("span", { class: "ct-muted" }, ` (${c.rule}${c.round > 1 ? `, ${t("automation.round", { n: c.round })}` : ""})`),
            ),
          ),
        )
      : r.matched
        ? h("p", { class: "ct-muted" }, t("automation.testNoChanges"))
        : null,
    r.failed.length ? h("ul", { class: "ct-automation__failures" }, r.failed.map((f) => h("li", { class: "ct-form__error" }, `${f.rule.name}: ${f.message}`))) : null,
  );
}

// --- Last runs -----------------------------------------------------------------------------------

/**
 * The latest runs of a rule (newest first), errors only when asked, with more on request.
 * @param {Schema} schema
 * @param {Rule} rule
 * @param {boolean} errorsOnly
 */
async function showRuns(schema, rule, errorsOnly) {
  const dialog = h("dialog", { class: "ct-dialog ct-dialog--fit ct-automation__runs", "aria-label": t("automation.runsTitle", { name: rule.name }) });
  const list = h("ol", { class: "ct-list" });
  const state = h("p", { class: "ct-muted", role: "status" }, t("app.loading"));
  const more = h("button", { type: "button", class: "ct-button", hidden: true }, t("automation.more"));
  const only = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", checked: errorsOnly }));
  /** @type {number | null} */
  let next = null;
  /** The latest load: an answer to an earlier one (the filter changed meanwhile) is dropped. */
  let current = 0;
  const load = async (/** @type {boolean} */ fresh) => {
    const mine = ++current;
    if (fresh) {
      render(list);
      next = null;
    }
    state.hidden = false;
    state.textContent = t("app.loading");
    more.hidden = true;
    try {
      const q = new URLSearchParams({ rule: rule.key, limit: "50" });
      if (only.checked) q.set("outcome", "error");
      if (next !== null) q.set("before", String(next));
      const r = /** @type {{ runs: Run[], next: number | null }} */ (await api("GET", `/automation/runs?${q}`));
      if (mine !== current) return;
      next = r.next;
      list.append(...r.runs.map((run) => runRow(schema, run)));
      state.hidden = list.childElementCount > 0;
      state.textContent = only.checked ? t("automation.noErrors") : t("automation.noRuns");
      more.hidden = next === null;
    } catch (e) {
      if (mine !== current) return;
      state.textContent = "";
      render(state, h("span", { class: "ct-form__error", role: "alert" }, errorText(e)), " ", button(t("record.retry"), () => void load(list.childElementCount === 0), "ct-button--quiet"));
    }
  };
  more.addEventListener("click", () => void load(false));
  only.addEventListener("change", () => void load(true));
  render(
    dialog,
    h("h2", { class: "ct-dialog__title" }, t("automation.runsTitle", { name: rule.name })),
    h(
      "div",
      { class: "ct-dialog__body" },
      h("p", { class: "ct-muted" }, t("automation.runsIntro")),
      h("label", { class: "ct-check" }, only, t("automation.errorsOnly")),
      list,
      state,
      more,
    ),
    h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.close"))),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  await load(true);
}

/**
 * @param {Schema} schema
 * @param {Run} run
 */
function runRow(schema, run) {
  const type = entityType(schema, run.subject.type);
  return h(
    "li",
    { class: "ct-list__item ct-automation__run" },
    h(
      "div",
      { class: "ct-admin__main" },
      h("span", { class: run.outcome === "error" ? "ct-badge ct-badge--danger" : "ct-badge ct-badge--on" }, run.outcome === "error" ? t("automation.outcomeError") : t("automation.changes", { count: run.changes })),
      h("a", { href: recordHref(schema, run.subject) }, `${type?.label ?? run.subject.type} ${run.subject.id}`),
      h("span", { class: "ct-muted" }, formatDateTime(run.at)),
      run.round > 1 ? h("span", { class: "ct-muted" }, t("automation.round", { n: run.round })) : null,
      run.tx !== null ? h("span", { class: "ct-muted" }, t("journal.tx", { tx: run.tx })) : null,
      run.message ? h("span", { class: "ct-admin__choices ct-automation__message" }, run.message) : null,
    ),
  );
}
