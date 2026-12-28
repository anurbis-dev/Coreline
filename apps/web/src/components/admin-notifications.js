// Admin panel, notification rules (ADR-0023): who is told about what. Rules are data; people mute them for
// themselves, administrators add, edit, switch off, delete, and import them from a rules file. Watch and "created"
// rules tell the people at paths through links and the members of groups (ADR-0109).

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import {
  fieldsForKind,
  hasChoices,
  hasRecipients,
  isPath,
  KIND_HINTS,
  KIND_LABELS,
  MAX_RECIPIENT_HOPS,
  notifyFields,
  parseRulesFile,
  pathLabel,
  pathOptions,
  RULE_KEY,
  RULE_KINDS,
  RuleFormError,
  ruleBody,
  ruleWith,
} from "../lib/notification-rules.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {import("../lib/notification-rules.js").NotificationRule} NotificationRule
 * @typedef {import("../lib/notification-rules.js").RuleKind} RuleKind
 * @typedef {import("../lib/notification-rules.js").RuleBody} RuleBody
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {{ key: string, name: string }} Group
 */

/**
 * A field's label, or its key when the schema no longer has it.
 * @param {Schema} schema
 * @param {string} type
 * @param {string} key
 */
const fieldName = (schema, type, key) => entityType(schema, type)?.fields.find((f) => f.key === key)?.label ?? key;

/**
 * A group's name, or its key when it was deleted.
 * @param {Group[]} groups
 * @param {string} key
 */
const groupName = (groups, key) => groups.find((g) => g.key === key)?.name ?? t("notify.deletedGroup", { key });

/**
 * "Tasks · Status · tells Assignees, Leads · when Final" for the list.
 * @param {Schema} schema
 * @param {Group[]} groups
 * @param {NotificationRule} rule
 */
function ruleSummary(schema, groups, rule) {
  const type = entityType(schema, rule.entityType);
  const parts = [type?.labelPlural ?? rule.entityType, rule.field ? fieldName(schema, rule.entityType, rule.field) : t("notify.whenCreated")];
  if (hasRecipients(rule.kind)) {
    const tells = [...rule.notify.map((p) => pathLabel(schema.entityTypes, rule.entityType, p)), ...(rule.notifyGroups ?? []).map((g) => groupName(groups, g))];
    parts.push(t("notify.tells", { fields: tells.join(", ") }));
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
  const [schema, data, groupList] = await Promise.all([
    loadSchema(),
    /** @type {Promise<{ rules: NotificationRule[] }>} */ (api("GET", "/notification-rules")),
    /** @type {Promise<{ groups: Group[] }>} */ (api("GET", "/admin/groups")),
  ]);
  const groups = groupList.groups;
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
        button(t("notify.add"), () => void editRule(schema, groups, null).then((ok) => ok && redraw()), "ct-button--primary"),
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
            h("span", { class: "ct-muted ct-admin__choices" }, ruleSummary(schema, groups, rule)),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            button(t("admin.edit"), () => void editRule(schema, groups, rule).then((ok) => ok && redraw())),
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
 * fields exist, a watched field with choices offers "only when it becomes…"; watch and "created" rules choose the
 * people told: link fields of the record, paths through links built step by step, and groups (ADR-0109).
 * @param {Schema} schema
 * @param {Group[]} groups
 * @param {NotificationRule | null} rule
 * @returns {{ element: HTMLElement, read: () => Omit<RuleBody, "label"> & { field: string } }}
 */
function ruleEditor(schema, groups, rule) {
  const state = {
    kind: /** @type {RuleKind} */ (rule?.kind ?? "link_added"),
    entityType: rule?.entityType ?? schema.entityTypes[0]?.key ?? "",
    field: rule?.field ?? "",
    /** Recipient paths, in the order chosen (a plain link field is a path of one segment). */
    notify: [...(rule?.notify ?? [])],
    groups: new Set(rule?.notifyGroups ?? []),
    values: new Set((rule?.values ?? []).map(String)),
    enabled: rule?.enabled ?? true,
    /** The path being built: the segments chosen so far. */
    building: /** @type {string[]} */ ([]),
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
  /**
   * @param {string} legend
   * @param {{ value: string, label: string }[]} options
   * @param {{ has: (v: string) => boolean, add: (v: string) => unknown, delete: (v: string) => unknown }} chosen
   * @param {string} hint
   * @param {string} [empty]
   */
  const checks = (legend, options, chosen, hint, empty = t("notify.noLinkFields")) =>
    h(
      "fieldset",
      { class: "ct-form__checks" },
      h("legend", { class: "ct-label" }, legend),
      options.length ? null : h("p", { class: "ct-muted" }, empty),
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
  // The record's own link fields are boxes; longer paths are a list with Remove, and a builder adds one.
  const directPaths = {
    has: (/** @type {string} */ v) => state.notify.includes(v),
    add: (/** @type {string} */ v) => {
      if (!state.notify.includes(v)) state.notify.push(v);
    },
    delete: (/** @type {string} */ v) => {
      state.notify = state.notify.filter((x) => x !== v);
    },
  };
  const pathBuilder = () => {
    const types = schema.entityTypes;
    let at = state.entityType;
    /** @type {import("../lib/notification-rules.js").PathOption | undefined} */
    let last;
    for (const segment of state.building) {
      last = pathOptions(types, at).find((o) => o.segment === segment);
      if (!last) break;
      at = last.to;
    }
    const path = state.building.join(".");
    const canAdd = Boolean(last?.final) && isPath(types, state.entityType, path) && !state.notify.includes(path);
    const hops = state.building.length;
    // A polymorphic link without a type cannot be followed; past the depth limit only people fields are offered.
    const options = (last && !last.to) || hops > MAX_RECIPIENT_HOPS ? [] : pathOptions(types, at).filter((o) => hops < MAX_RECIPIENT_HOPS || o.final);
    return h(
      "div",
      { class: "ct-notify-path" },
      hops ? h("p", { class: "ct-notify-path__so-far" }, pathLabel(types, state.entityType, path)) : null,
      options.length
        ? h(
            "label",
            { class: "ct-form__field" },
            h("span", { class: "ct-label" }, hops ? t("notify.pathNext") : t("notify.pathStart")),
            h(
              "select",
              {
                class: "ct-input",
                onchange: (e) => {
                  const v = /** @type {HTMLSelectElement} */ (e.target).value;
                  if (v) state.building.push(v);
                  draw();
                },
              },
              h("option", { value: "" }, t("notify.pathChoose")),
              options.map((o) => h("option", { value: o.segment }, o.label)),
            ),
          )
        : null,
      hops
        ? h(
            "div",
            { class: "ct-notify-path__actions" },
            button(t("notify.pathBack"), () => {
              state.building.pop();
              draw();
            }),
            canAdd
              ? button(
                  t("notify.pathAdd"),
                  () => {
                    state.notify.push(path);
                    state.building = [];
                    draw();
                  },
                  "ct-button--primary",
                )
              : null,
          )
        : null,
    );
  };
  const recipients = (/** @type {import("../lib/schema.js").EntityType} */ type) => {
    const direct = notifyFields(type).map((f) => ({ value: f.key, label: f.label }));
    const longer = state.notify.filter((p) => !direct.some((d) => d.value === p));
    return [
      checks(t("notify.notify"), direct, directPaths, ""),
      h(
        "fieldset",
        { class: "ct-form__checks" },
        h("legend", { class: "ct-label" }, t("notify.paths")),
        h("p", { class: "ct-form__hint ct-muted" }, t("notify.pathsHint")),
        longer.length
          ? h(
              "ul",
              { class: "ct-notify-path__list" },
              longer.map((p) =>
                h(
                  "li",
                  { class: "ct-notify-path__item" },
                  h("span", {}, pathLabel(schema.entityTypes, state.entityType, p)),
                  button(t("notify.pathRemove"), () => {
                    directPaths.delete(p);
                    draw();
                  }),
                ),
              ),
            )
          : null,
        pathBuilder(),
      ),
      checks(t("notify.groups"), groups.map((g) => ({ value: g.key, label: g.name })), state.groups, t("notify.recipientsHint"), t("notify.noGroups")),
    ];
  };
  // Values belong to one field: picking another field (or type) starts with none, so nothing hidden is saved.
  const setField = (/** @type {string} */ key) => {
    if (key !== state.field) state.values.clear();
    state.field = key;
  };
  const draw = () => {
    const type = entityType(schema, state.entityType);
    const fields = type ? fieldsForKind(type, state.kind) : [];
    if (state.kind !== "created" && !fields.some((f) => f.key === state.field)) setField(fields[0]?.key ?? "");
    const field = fields.find((f) => f.key === state.field);
    render(
      box,
      select(t("notify.kind"), state.kind, RULE_KINDS.map((k) => ({ value: k, label: t(KIND_LABELS[k]) })), (v) => (state.kind = /** @type {RuleKind} */ (v))),
      h("p", { class: "ct-form__hint ct-muted" }, t(KIND_HINTS[state.kind])),
      select(t("admin.entityType"), state.entityType, schema.entityTypes.map((x) => ({ value: x.key, label: x.labelPlural })), (v) => {
        if (v !== state.entityType) {
          state.values.clear();
          // Paths are read from the type: another type starts with none.
          state.notify = [];
          state.building = [];
        }
        state.entityType = v;
      }),
      state.kind === "created"
        ? null
        : fields.length
          ? select(state.kind === "watch_field" ? t("notify.watchedField") : state.kind === "mention" ? t("notify.textField") : t("notify.linkField"), state.field, fields.map((f) => ({ value: f.key, label: f.label })), setField)
          : h("p", { class: "ct-form__error" }, t("notify.noFieldsForKind")),
      hasRecipients(state.kind) && type ? recipients(type) : null,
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
    read: () => ({ kind: state.kind, entityType: state.entityType, field: state.field, notify: [...state.notify], notifyGroups: [...state.groups], values: [...state.values], enabled: state.enabled }),
  };
}

/**
 * @param {Schema} schema
 * @param {Group[]} groups
 * @param {NotificationRule | null} rule null to add one
 */
function editRule(schema, groups, rule) {
  const editor = ruleEditor(schema, groups, rule);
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
        body = ruleBody({ ...v.rule, label: v.label }, type, {
          choices: field && hasChoices(field) ? choicesOf(schema, field).map((c) => c.key) : [],
          original: rule,
          types: schema.entityTypes,
          // A group deleted since the rule was saved is dropped on save (the server would refuse it).
          groups: groups.map((g) => g.key),
        });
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
