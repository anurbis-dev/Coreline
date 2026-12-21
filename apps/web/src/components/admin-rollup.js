// "Status from linked records" in the field form (ADR-0058, ADR-0063): edits a status or choice field's
// `settings.rollup`, the rules that suggest its value from the records linking to it (a shot's status from its tasks).

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { FormError } from "../lib/form.js";
import { MAX_RULES, MAX_VALUES, rollupSources, rowsOf, ruleFrom, sameRule, storedRule } from "../lib/rollup-rule.js";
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
  const body = h("div", { class: "ct-form ct-rollup__body" });
  /** The rows as edited; values of another field stay, so switching the field back keeps them. @type {RuleRow[]} */
  const rows = rowsOf(stored);
  /** "Otherwise", as chosen ("" is no suggestion). */
  let elseValue = stored?.else ?? "";
  /** The selects of the rules' results, with their rows. @type {WeakMap<HTMLSelectElement, RuleRow>} */
  const thenRows = new WeakMap();
  /** The field's own values, the last valid list while a new choice is being typed. @type {Choice[]} */
  let lastChoices = [];
  const mine = () => {
    try {
      lastChoices = parentChoices();
    } catch {
      // A choice key still being typed: the list as it was.
    }
    return lastChoices;
  };

  const sourceKey = (/** @type {{ type: { key: string }, via: { key: string } }} */ s) => `${s.type.key}.${s.via.key}`;
  fill(
    source,
    sources.map((s) => ({ value: sourceKey(s), label: t("rollup.sourceOption", { type: s.type.labelPlural ?? s.type.label, link: s.via.label }) })),
    stored ? `${stored.type}.${stored.via}` : undefined,
  );
  const current = () => sources.find((s) => sourceKey(s) === source.value) ?? null;
  // A stored rule whose link or field is no longer offered (retired): kept as it is until the section is edited.
  const storedSource = stored ? sources.find((s) => sourceKey(s) === `${stored.type}.${stored.via}`) : undefined;
  const broken = Boolean(stored && (!storedSource || !storedSource.fields.some((f) => f.key === stored.field)));
  let touched = false;
  const childChoices = () => {
    const s = current();
    const f = s?.fields.find((x) => x.key === childField.value);
    return f ? choicesOf(schema, /** @type {Field} */ (f)) : [];
  };

  /**
   * A result select with this field's values; a value no longer among them is cleared, so the form says it is missing.
   * @param {HTMLSelectElement} select
   * @param {string} blank
   * @param {string} value
   * @returns {string} the value it shows
   */
  const fillValues = (select, blank, value) => {
    const options = [{ value: "", label: blank }, ...mine().map(choiceOption)];
    fill(select, options, value);
    return options.some((o) => o.value === value) ? value : "";
  };

  /** Draws the rules; the boxes show the values the chosen field has. */
  const drawRules = () => {
    const values = childChoices();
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
        row.then = fillValues(then, t("rollup.pick"), row.then);
        thenRows.set(then, row);
        then.addEventListener("change", () => (row.then = then.value));
        const checks = values.map((c) => {
          const box = h("input", { type: "checkbox", checked: row.values.includes(c.key) });
          box.addEventListener("change", () => {
            row.values = box.checked ? [...row.values.filter((k) => k !== c.key), c.key] : row.values.filter((k) => k !== c.key);
            // In the field's own order.
            const order = values.map((x) => x.key);
            row.values.sort((a, b) => order.indexOf(a) - order.indexOf(b));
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
    elseValue = fillValues(otherwise, t("rollup.noSuggestion"), elseValue);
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
  otherwise.addEventListener("change", () => (elseValue = otherwise.value));
  source.addEventListener("change", drawFields);
  childField.addEventListener("change", drawRules);
  // The field's own values can change in the same form (a choice field's list): the "then" lists follow on focus.
  body.addEventListener("focusin", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLSelectElement)) return;
    if (el === otherwise) elseValue = fillValues(el, t("rollup.noSuggestion"), elseValue);
    const row = thenRows.get(el);
    if (row) row.then = fillValues(el, t("rollup.pick"), row.then);
  });
  // Any edit in the section makes it the rule to save, even one that was broken.
  body.addEventListener("change", () => (touched = true));
  body.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("button")) touched = true;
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
    { class: "ct-form__rows ct-rollup" },
    h("label", { class: "ct-check" }, on, t("rollup.on")),
    sources.length ? null : h("p", { class: "ct-form__hint ct-muted" }, t("rollup.noSources", { type: type.label })),
    broken && stored ? h("p", { class: "ct-form__error", role: "alert" }, t("rollup.broken", { link: `${stored.type}.${stored.via}`, field: stored.field })) : null,
    body,
  );
  return {
    element,
    read: () => {
      if (!on.checked) return stored ? null : undefined;
      // A broken rule nobody edited stays as stored: saving the field's label does not rewrite it.
      if (broken && !touched) return undefined;
      const s = current();
      const known = new Set(childChoices().map((c) => c.key));
      const now = rows.map((r) => ({ ...r, values: r.values.filter((v) => known.has(v)) }));
      const r = ruleFrom({ type: s?.type.key ?? "", via: s?.via.key ?? "", field: childField.value, rows: now, else: elseValue, auto: auto.checked });
      if (!r.ok) throw new FormError(t(r.error, { count: r.error === "rollup.tooMany" ? MAX_RULES : MAX_VALUES }));
      return sameRule(r.rule, stored) ? undefined : r.rule;
    },
  };
}
