// Admin panel, notification rules (ADR-0023): who is told about what. Rules are data; people mute them for
// themselves, administrators add, edit, switch off, delete, and import them from a rules file.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import { fieldsForKind, hasChoices, KIND_HINTS, KIND_LABELS, notifyFields, parseRulesFile, RULE_KEY, RULE_KINDS, RuleFormError, ruleBody, ruleWith } from "../lib/notification-rules.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {import("../lib/notification-rules.js").NotificationRule} NotificationRule
 * @typedef {import("../lib/notification-rules.js").RuleKind} RuleKind
 * @typedef {import("../lib/notification-rules.js").RuleBody} RuleBody
 * @typedef {import("../lib/schema.js").Schema} Schema
 */

/**
 * A field's label, or its key when the schema no longer has it.
 * @param {Schema} schema
 * @param {string} type
 * @param {string} key
 */
const fieldName = (schema, type, key) => entityType(schema, type)?.fields.find((f) => f.key === key)?.label ?? key;

/**
 * "Tasks · Status · tells Assignees · when Final" for the list.
 * @param {Schema} schema
 * @param {NotificationRule} rule
 */
function ruleSummary(schema, rule) {
  const type = entityType(schema, rule.entityType);
  const parts = [type?.labelPlural ?? rule.entityType, fieldName(schema, rule.entityType, rule.field)];
  if (rule.kind === "watch_field") {
    parts.push(t("notify.tells", { fields: rule.notify.map((k) => fieldName(schema, rule.entityType, k)).join(", ") }));
    if (rule.values?.length) {
      const field = type?.fields.find((f) => f.key === rule.field);
      const choices = field ? choicesOf(schema, field) : [];
      parts.push(t("notify.whenValues", { values: rule.values.map((v) => choices.find((c) => c.key === v)?.label ?? String(v)).join(", ") }));
    }
  }
  return parts.join(" · ");
}

/**
 * @param {HTMLElement} el
 * @param {string} [message] the result of the last import or a failed switch
 */
export async function renderNotificationRules(el, message = "") {
  const [schema, data] = await Promise.all([loadSchema(), /** @type {Promise<{ rules: NotificationRule[] }>} */ (api("GET", "/notification-rules"))]);
  const redraw = (text = "") => reload(el, () => renderNotificationRules(el, text));
  const file = h("input", {
    type: "file",
    accept: "application/json,.json",
    hidden: true,
    onchange: () => {
      const chosen = file.files?.[0];
      file.value = "";
      if (chosen) void importRules(chosen).then((text) => text !== null && redraw(text));
    },
  });
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.notifications")),
      h(
        "div",
        { class: "ct-admin__actions" },
        button(t("notify.import"), () => file.click()),
        button(t("notify.add"), () => void editRule(schema, null).then((ok) => ok && redraw()), "ct-button--primary"),
        file,
      ),
    ),
    h("p", { class: "ct-muted" }, t("notify.intro")),
    message ? h("p", { role: "status" }, message) : null,
    data.rules.length === 0 ? h("p", { class: "ct-muted" }, t("notify.none")) : null,
    h(
      "ul",
      { class: "ct-list" },
      data.rules.map((rule) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, rule.label),
            h("code", { class: "ct-muted" }, rule.key),
            h("span", { class: "ct-admin__flags" }, h("span", { class: "ct-badge" }, t(KIND_LABELS[rule.kind] ?? rule.kind)), rule.enabled ? null : h("span", { class: "ct-badge" }, t("notify.off"))),
            h("span", { class: "ct-muted ct-admin__choices" }, ruleSummary(schema, rule)),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.edit"), () => void editRule(schema, rule).then((ok) => ok && redraw())),
            button(rule.enabled ? t("notify.disable") : t("notify.enable"), () =>
              void api("PUT", `/notification-rules/${rule.key}`, ruleWith(rule, { enabled: !rule.enabled })).then(
                () => redraw(),
                (e) => redraw(errorText(e)),
              ),
            ),
            button(t("notify.delete"), () =>
              void confirmAction(t("notify.deleteTitle", { name: rule.label }), t("notify.deleteText"), t("notify.delete"), () => api("DELETE", `/notification-rules/${rule.key}`)).then((ok) => ok && redraw()),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * The part of the rule form that depends on itself: the kind decides which fields can be chosen, the type which
 * fields exist, a watched field with choices offers "only when it becomes…".
 * @param {Schema} schema
 * @param {NotificationRule | null} rule
 * @returns {{ element: HTMLElement, read: () => Omit<RuleBody, "label"> }}
 */
function ruleEditor(schema, rule) {
  const state = {
    kind: /** @type {RuleKind} */ (rule?.kind ?? "link_added"),
    entityType: rule?.entityType ?? schema.entityTypes[0]?.key ?? "",
    field: rule?.field ?? "",
    notify: new Set(rule?.notify ?? []),
    values: new Set((rule?.values ?? []).map(String)),
    enabled: rule?.enabled ?? true,
  };
  const box = h("div", { class: "ct-form__rows" });
  const select = (/** @type {string} */ label, /** @type {string} */ value, /** @type {{ value: string, label: string }[]} */ options, /** @type {(v: string) => void} */ set) =>
    h(
      "label",
      { class: "ct-form__field" },
      h("span", { class: "ct-label" }, label),
      h(
        "select",
        { class: "ct-input", onchange: (e) => { set(/** @type {HTMLSelectElement} */ (e.target).value); draw(); } },
        options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label)),
      ),
    );
  const checks = (/** @type {string} */ legend, /** @type {{ value: string, label: string }[]} */ options, /** @type {Set<string>} */ chosen, /** @type {string} */ hint) =>
    h(
      "fieldset",
      { class: "ct-form__checks" },
      h("legend", { class: "ct-label" }, legend),
      options.length ? null : h("p", { class: "ct-muted" }, t("notify.noLinkFields")),
      options.map((o) =>
        h(
          "label",
          { class: "ct-check" },
          h("input", { type: "checkbox", checked: chosen.has(o.value), onchange: (e) => (/** @type {HTMLInputElement} */ (e.target).checked ? chosen.add(o.value) : chosen.delete(o.value)) }),
          o.label,
        ),
      ),
      hint ? h("p", { class: "ct-form__hint ct-muted" }, hint) : null,
    );
  // Values belong to one field: picking another field (or type) starts with none, so nothing hidden is saved.
  const setField = (/** @type {string} */ key) => {
    if (key !== state.field) state.values.clear();
    state.field = key;
  };
  const draw = () => {
    const type = entityType(schema, state.entityType);
    const fields = type ? fieldsForKind(type, state.kind) : [];
    if (!fields.some((f) => f.key === state.field)) setField(fields[0]?.key ?? "");
    const field = fields.find((f) => f.key === state.field);
    render(
      box,
      select(t("notify.kind"), state.kind, RULE_KINDS.map((k) => ({ value: k, label: t(KIND_LABELS[k]) })), (v) => (state.kind = /** @type {RuleKind} */ (v))),
      h("p", { class: "ct-form__hint ct-muted" }, t(KIND_HINTS[state.kind])),
      select(t("admin.entityType"), state.entityType, schema.entityTypes.map((x) => ({ value: x.key, label: x.labelPlural })), (v) => {
        if (v !== state.entityType) state.values.clear();
        state.entityType = v;
      }),
      fields.length
        ? select(state.kind === "watch_field" ? t("notify.watchedField") : state.kind === "mention" ? t("notify.textField") : t("notify.linkField"), state.field, fields.map((f) => ({ value: f.key, label: f.label })), setField)
        : h("p", { class: "ct-form__error" }, t("notify.noFieldsForKind")),
      state.kind === "watch_field" && type
        ? checks(t("notify.notify"), notifyFields(type).map((f) => ({ value: f.key, label: f.label })), state.notify, t("notify.notifyHint"))
        : null,
      state.kind === "watch_field" && field && hasChoices(field)
        ? checks(t("notify.values"), choicesOf(schema, field).map((c) => ({ value: c.key, label: c.label ?? c.key })), state.values, t("notify.valuesHint"))
        : null,
      h(
        "label",
        { class: "ct-check" },
        h("input", { type: "checkbox", checked: state.enabled, onchange: (e) => (state.enabled = /** @type {HTMLInputElement} */ (e.target).checked) }),
        t("notify.enabledQuestion"),
      ),
    );
  };
  draw();
  return {
    element: box,
    read: () => ({ kind: state.kind, entityType: state.entityType, field: state.field, notify: [...state.notify], values: [...state.values], enabled: state.enabled }),
  };
}

/**
 * @param {Schema} schema
 * @param {NotificationRule | null} rule null to add one
 */
function editRule(schema, rule) {
  const editor = ruleEditor(schema, rule);
  return openForm({
    title: rule ? t("notify.editTitle", { name: rule.label }) : t("notify.add"),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: rule?.label ?? "", placeholder: t("notify.labelExample") },
      ...(rule ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint"), placeholder: "task_assigned" })]),
      { key: "rule", label: t("notify.what"), type: "custom", section: true, element: editor.element, read: editor.read },
    ],
    submit: async (v) => {
      const key = rule ? rule.key : String(v.key).trim();
      if (!RULE_KEY.test(key)) throw new FormError(t("notify.problem.badKey"));
      let body;
      try {
        const type = entityType(schema, v.rule.entityType);
        const field = type?.fields.find((f) => f.key === v.rule.field);
        body = ruleBody({ ...v.rule, label: v.label }, type, { choices: field && hasChoices(field) ? choicesOf(schema, field).map((c) => c.key) : [], original: rule });
      } catch (e) {
        if (e instanceof RuleFormError) throw new FormError(t(e.code));
        throw e;
      }
      if (!rule) {
        // PUT replaces; adding must not overwrite a rule that already has this key.
        const { rules } = /** @type {{ rules: NotificationRule[] }} */ (await api("GET", "/notification-rules"));
        if (rules.some((r) => r.key === key)) throw new FormError(t("admin.keyTaken"));
      }
      return api("PUT", `/notification-rules/${key}`, body);
    },
  });
}

/**
 * Reads a rules file, asks before saving, saves each rule (replacing rules with the same keys, as
 * `coreline notifications import-rules` does), and says which were saved and which the server refused.
 * @param {File} chosen
 * @returns {Promise<string | null>} the result, or null when cancelled
 */
async function importRules(chosen) {
  /** @type {{ key: string, body: RuleBody }[]} */
  let rules;
  try {
    rules = parseRulesFile(await chosen.text());
  } catch (e) {
    if (e instanceof RuleFormError) return e.key ? `${e.key}: ${t(e.code)}` : t(e.code);
    throw e;
  }
  /** @type {string[]} */
  const saved = [];
  /** @type {string[]} */
  const failed = [];
  const ok = await confirmAction(t("notify.importTitle"), t("notify.importText", { count: rules.length, keys: rules.map((r) => r.key).join(", ") }), t("notify.importConfirm"), async () => {
    for (const r of rules) {
      try {
        await api("PUT", `/notification-rules/${r.key}`, r.body);
        saved.push(r.key);
      } catch (e) {
        failed.push(`${r.key} (${errorText(e)})`);
      }
    }
  });
  if (!ok) return null;
  return [t("notify.imported", { count: saved.length }), failed.length ? t("notify.importFailed", { rules: failed.join("; ") }) : ""].filter(Boolean).join(" ");
}
