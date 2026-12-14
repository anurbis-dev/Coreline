// "Status from linked records" in the field form (ADR-0058, ADR-0063): edits a status or choice field's
// `settings.rollup`, the rules that suggest its value from the records linking to it (a shot's status from its tasks).

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { FormError } from "../lib/form.js";
import { MAX_RULES, rollupSources, rowsOf, ruleFrom, sameRule, storedRule } from "../lib/rollup-rule.js";
import { choicesOf } from "../lib/schema.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/schema.js").Choice} Choice
 * @typedef {import("../lib/rollup-rule.js").RuleRow} RuleRow
 * @typedef {import("../lib/rollup-rule.js").RollupRule} RollupRule
 */

let ids = 0;

/**
 * @param {HTMLSelectElement} select
 * @param {{ value: string, label: string }[]} options
 * @param {string} [value]
 */
function fill(select, options, value) {
  const want = value ?? select.value;
  render(select, ...options.map((o) => h("option", { value: o.value }, o.label)));
  if (options.some((o) => o.value === want)) select.value = want;
}

/** @param {Choice} c */
const choiceOption = (c) => ({ value: c.key, label: c.label ?? c.key });

/**
 * The rollup section of a status or choice field's form. `read` gives the rule to save, `null` to remove one, or
 * `undefined` when nothing changed; an incomplete rule is a FormError.
 * @param {Schema} schema
 * @param {EntityType} type the field's type
 * @param {Field} field
 * @param {() => Choice[]} parentChoices the field's own values, as the form has them now
 * @returns {{ element: HTMLElement, read: () => RollupRule | null | undefined }}
 */
export function rollupEditor(schema, type, field, parentChoices) {
  const stored = storedRule(/** @type {Record<string, unknown>} */ (field.settings ?? {}).rollup);
  const sources = rollupSources(schema.entityTypes, type.key);
  const on = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", checked: Boolean(stored), disabled: !sources.length && !stored }));
  const source = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", id: `ct-rollup-${++ids}` }));
  const childField = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", id: `ct-rollup-${++ids}` }));
  const otherwise = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", id: `ct-rollup-${++ids}` }));
  const auto = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", checked: Boolean(stored?.auto) }));
  const list = h("ol", { class: "ct-rollup__rules" });
  const body = h("div", { class: "ct-rollup__body" });
  /** @type {RuleRow[]} */
  let rows = rowsOf(stored);

  const sourceKey = (/** @type {{ type: { key: string }, via: { key: string } }} */ s) => `${s.type.key}.${s.via.key}`;
  fill(
    source,
    sources.map((s) => ({ value: sourceKey(s), label: t("rollup.sourceOption", { type: s.type.labelPlural ?? s.type.label, link: s.via.label }) })),
    stored ? `${stored.type}.${stored.via}` : undefined,
  );
  const current = () => sources.find((s) => sourceKey(s) === source.value) ?? null;
  const childChoices = () => {
    const s = current();
    const f = s?.fields.find((x) => x.key === childField.value);
    return f ? choicesOf(schema, /** @type {Field} */ (f)) : [];
  };

  /** Keeps the rows' values when they still exist; draws the rules. */
  const drawRules = () => {
    const values = childChoices();
    const mine = parentChoices();
    const known = new Set(values.map((c) => c.key));
    rows = rows.map((r) => ({ ...r, values: r.values.filter((v) => known.has(v)) }));
    render(
      list,
      ...rows.map((row, i) => {
        const mode = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input ct-rollup__mode", "aria-label": t("rollup.mode") }));
        fill(mode, [
          { value: "any", label: t("rollup.any") },
          { value: "all", label: t("rollup.all") },
        ], row.mode);
        mode.addEventListener("change", () => (row.mode = mode.value === "all" ? "all" : "any"));
        const then = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", "aria-label": t("rollup.then") }));
        fill(then, [{ value: "", label: t("rollup.pick") }, ...mine.map(choiceOption)], row.then);
        then.addEventListener("change", () => (row.then = then.value));
        const checks = values.map((c) => {
          const box = h("input", { type: "checkbox", checked: row.values.includes(c.key) });
          box.addEventListener("change", () => {
            row.values = values.map((x) => x.key).filter((k) => (k === c.key ? box.checked : row.values.includes(k)));
          });
          return h("label", { class: "ct-check ct-rollup__value" }, box, c.label ?? c.key);
        });
        const move = (/** @type {number} */ by) => {
          const j = i + by;
          if (j < 0 || j >= rows.length) return;
          [rows[i], rows[j]] = [/** @type {RuleRow} */ (rows[j]), /** @type {RuleRow} */ (rows[i])];
          drawRules();
        };
        return h(
          "li",
          { class: "ct-rollup__rule" },
          h("div", { class: "ct-rollup__when" }, mode, h("span", { class: "ct-muted" }, t("rollup.of"))),
          h("div", { class: "ct-rollup__values" }, checks.length ? checks : h("span", { class: "ct-muted" }, t("rollup.noValues"))),
          h("div", { class: "ct-rollup__then" }, h("span", { class: "ct-muted" }, t("rollup.thenLabel")), then),
          h(
            "div",
            { class: "ct-rollup__tools" },
            h("button", { type: "button", class: "ct-tool", title: t("rollup.up"), "aria-label": t("rollup.up"), disabled: i === 0, onclick: () => move(-1) }, icon("arrow-up")),
            h("button", { type: "button", class: "ct-tool", title: t("rollup.down"), "aria-label": t("rollup.down"), disabled: i === rows.length - 1, onclick: () => move(1) }, icon("arrow-down")),
            h(
              "button",
              {
                type: "button",
                class: "ct-tool",
                title: t("rollup.removeRule"),
                "aria-label": t("rollup.removeRule"),
                onclick: () => {
                  rows.splice(i, 1);
                  drawRules();
                },
              },
              icon("x"),
            ),
          ),
        );
      }),
    );
    fill(otherwise, [{ value: "", label: t("rollup.noSuggestion") }, ...mine.map(choiceOption)], otherwise.value || (stored?.else ?? ""));
    add.disabled = rows.length >= MAX_RULES;
  };

  const drawFields = () => {
    const s = current();
    fill(childField, (s?.fields ?? []).map((f) => ({ value: f.key, label: f.label })), stored && s && `${stored.type}.${stored.via}` === source.value ? stored.field : undefined);
    drawRules();
  };

  const add = /** @type {HTMLButtonElement} */ (
    h(
      "button",
      {
        type: "button",
        class: "ct-button ct-button--quiet",
        onclick: () => {
          rows.push({ mode: "any", values: [], then: "" });
          drawRules();
        },
      },
      icon("plus"),
      t("rollup.addRule"),
    )
  );
  source.addEventListener("change", drawFields);
  childField.addEventListener("change", drawRules);
  // The field's own values can change in the same form (a choice field's list): the "then" lists follow on focus.
  body.addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLSelectElement && (e.target.getAttribute("aria-label") === t("rollup.then") || e.target === otherwise)) {
      const keep = e.target.value;
      const blank = e.target === otherwise ? t("rollup.noSuggestion") : t("rollup.pick");
      fill(e.target, [{ value: "", label: blank }, ...parentChoices().map(choiceOption)], keep);
    }
  });
  drawFields();

  render(
    body,
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: source.id }, t("rollup.source")), source),
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: childField.id }, t("rollup.field")), childField),
    h("p", { class: "ct-label ct-rollup__heading" }, t("rollup.rules")),
    h("p", { class: "ct-form__hint ct-muted" }, t("rollup.rulesHint")),
    list,
    add,
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: otherwise.id }, t("rollup.otherwise")), otherwise),
    h("label", { class: "ct-check" }, auto, t("rollup.auto")),
    h("p", { class: "ct-form__hint ct-muted" }, t("rollup.autoHint")),
  );
  const showBody = () => (body.hidden = !on.checked);
  on.addEventListener("change", showBody);
  showBody();

  const element = h(
    "div",
    { class: "ct-rollup" },
    h("label", { class: "ct-check" }, on, t("rollup.on")),
    sources.length ? null : h("p", { class: "ct-form__hint ct-muted" }, t("rollup.noSources", { type: type.label })),
    body,
  );
  return {
    element,
    read: () => {
      if (!on.checked) return stored ? null : undefined;
      const s = current();
      const r = ruleFrom({ type: s?.type.key ?? "", via: s?.via.key ?? "", field: childField.value, rows, else: otherwise.value, auto: auto.checked });
      if (!r.ok) throw new FormError(t(r.error));
      return sameRule(r.rule, stored) ? undefined : r.rule;
    },
  };
}
