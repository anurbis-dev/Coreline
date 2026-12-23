// The conditional formatting editor (ADR-0089), opened from the page's view menu: an ordered list of rules, each a
// condition (the shared filter builder), what it colours (the whole row or one column's cells), a theme colour and
// bold. Changes apply at once, so the grid behind shows the result while the dialog is open.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { HIGHLIGHT_COLORS, MAX_HIGHLIGHTS, ROW_TARGET, moveHighlight } from "../../lib/highlights.js";
import { links } from "../../lib/links.js";
import { choicesOf } from "../../lib/schema.js";
import { checkItem } from "../../ui/controls.js";
import { icon } from "../../ui/icons.js";
import { OP_LABELS, editFilter } from "../ct-filter-dialog.js";
import { openDialog } from "./rules-dialog.js";

/**
 * @typedef {import("../../lib/highlights.js").HighlightRule} HighlightRule
 * @typedef {import("../../lib/highlights.js").HighlightColor} HighlightColor
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 */

/** @type {Record<HighlightColor, string>} */
const COLOR_LABELS = {
  red: "highlights.color.red",
  orange: "highlights.color.orange",
  yellow: "highlights.color.yellow",
  green: "highlights.color.green",
  teal: "highlights.color.teal",
  blue: "highlights.color.blue",
  purple: "highlights.color.purple",
  gray: "highlights.color.gray",
};

/**
 * Conditions in a filter, in order: the leaves of its and / or / not tree.
 * @param {unknown} node
 * @returns {{ field: string, op: string, value?: unknown }[]}
 */
function conditionsOf(node) {
  if (!node || typeof node !== "object") return [];
  const n = /** @type {Record<string, unknown>} */ (node);
  if (Array.isArray(n.and)) return n.and.flatMap(conditionsOf);
  if (Array.isArray(n.or)) return n.or.flatMap(conditionsOf);
  if (n.not) return conditionsOf(n.not);
  return typeof n.field === "string" ? [/** @type {{ field: string, op: string, value?: unknown }} */ (n)] : [];
}

/**
 * A short reading of a rule's condition: its first condition in words, and how many more there are.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {unknown} filter
 */
export function describeFilter(schema, type, filter) {
  const all = conditionsOf(filter);
  const first = all[0];
  if (!first) return t("highlights.always");
  const field = type.fields.find((f) => f.key === first.field);
  const label = OP_LABELS[first.op];
  const op = label ? t(label) : first.op;
  const value = first.value === undefined ? "" : ` ${valueText(schema, field, first.value)}`;
  const text = `${field?.label ?? first.field} ${op}${value}`;
  return all.length > 1 ? t("highlights.more", { text, count: all.length - 1 }) : text;
}

/**
 * @param {Schema} schema
 * @param {Field | undefined} field
 * @param {unknown} value
 * @returns {string}
 */
function valueText(schema, field, value) {
  if (Array.isArray(value)) return value.map((v) => valueText(schema, field, v)).join(", ");
  if (value === true) return t("filter.yes");
  if (value === false) return t("filter.no");
  if (value && typeof value === "object") {
    const v = /** @type {Record<string, any>} */ (value);
    if (v.me) return t("filter.me");
    if (v.myProjects) return t("filter.myProjects");
    if (typeof v.type === "string" && Number.isInteger(v.id)) return links.name({ type: v.type, id: v.id }) ?? `#${v.id}`;
    // Relative dates: "7 days", or a calendar period ("this week").
    const unit = typeof v.unit === "string" && ["day", "week", "month", "year"].includes(v.unit) ? t(`filter.unit.${v.unit}`) : v.unit;
    if (Number.isInteger(v.n)) return `${v.n} ${unit}`;
    const offset = v.offset ?? 0;
    if (typeof v.unit === "string" && Number.isInteger(offset) && offset >= -1 && offset <= 1) return `${t(offset < 0 ? "filter.calendar.last" : offset > 0 ? "filter.calendar.next" : "filter.calendar.this")} ${unit}`;
    return "…";
  }
  if (field && typeof value === "string") {
    const choice = choicesOf(schema, field).find((c) => c.key === value);
    if (choice) return choice.label ?? choice.key;
  }
  return String(value);
}

/**
 * @param {{ schema: Schema, type: EntityType, rules: HighlightRule[], columns: { key: string, label: string }[],
 *   broken: () => Set<number>, onChange: (rules: HighlightRule[]) => void }} o `columns`: the columns a rule can colour
 *   (the shown ones); `broken`: rules that no longer fit the schema, as the page compiled them
 */
export function editHighlights(o) {
  let rules = [...o.rules];
  const box = h("div", { class: "ct-highlights" });
  const change = (/** @type {HighlightRule[]} */ next) => {
    rules = next;
    o.onChange(rules);
    draw();
  };
  /** @param {number} i @param {Partial<HighlightRule>} patch */
  const patch = (i, patch) => change(rules.map((r, x) => (x === i ? /** @type {HighlightRule} */ ({ ...r, ...patch }) : r)));

  /** Adds a rule: its condition first; a cancelled condition adds nothing. */
  const add = async () => {
    const filter = await editFilter({ schema: o.schema, type: o.type, filter: null });
    if (filter === undefined || filter === null) return;
    const color = HIGHLIGHT_COLORS.find((c) => !rules.some((r) => r.color === c)) ?? "red";
    change([...rules, { filter, color, target: ROW_TARGET }]);
  };

  const draw = () => {
    const broken = o.broken();
    render(
      box,
      rules.length === 0 ? h("p", { class: "ct-muted" }, t("highlights.empty")) : null,
      rules.length > 1 ? h("p", { class: "ct-muted ct-highlights__hint" }, t("highlights.order")) : null,
      h(
        "ol",
        { class: "ct-highlights__list" },
        rules.map((rule, i) => {
          const target = h(
            "select",
            { class: "ct-input ct-highlights__target", "aria-label": t("highlights.target"), onchange: () => patch(i, { target: target.value }) },
            h("option", { value: ROW_TARGET, selected: rule.target === ROW_TARGET }, t("highlights.row")),
            // A rule for a column not shown keeps it in the list, so the choice is not lost.
            [...o.columns, ...(rule.target !== ROW_TARGET && !o.columns.some((c) => c.key === rule.target) ? [{ key: rule.target, label: rule.target }] : [])].map((c) =>
              h("option", { value: c.key, selected: c.key === rule.target }, t("highlights.cell", { field: c.label })),
            ),
          );
          return h(
            "li",
            { class: "ct-highlights__rule", "data-hl": rule.color },
            h(
              "div",
              { class: "ct-highlights__top" },
              h(
                "button",
                {
                  type: "button",
                  class: "ct-button ct-highlights__condition",
                  title: t("highlights.editCondition"),
                  onclick: async () => {
                    const filter = await editFilter({ schema: o.schema, type: o.type, filter: rule.filter });
                    if (filter === undefined) return;
                    // An emptied condition would colour every row: it removes the rule instead, as the person sees.
                    if (filter === null) change(rules.filter((_, x) => x !== i));
                    else patch(i, { filter });
                  },
                },
                icon("filter"),
                h("span", { class: "ct-highlights__text" }, describeFilter(o.schema, o.type, rule.filter)),
              ),
              h("button", { type: "button", class: "ct-tool", title: t("highlights.up"), "aria-label": t("highlights.up"), disabled: i === 0, onclick: () => change(moveHighlight(rules, i, -1)) }, icon("arrow-up")),
              h("button", { type: "button", class: "ct-tool", title: t("highlights.down"), "aria-label": t("highlights.down"), disabled: i === rules.length - 1, onclick: () => change(moveHighlight(rules, i, 1)) }, icon("arrow-down")),
              h("button", { type: "button", class: "ct-tool", title: t("highlights.remove"), "aria-label": t("highlights.remove"), onclick: () => change(rules.filter((_, x) => x !== i)) }, icon("trash")),
            ),
            broken.has(i) ? h("p", { class: "ct-form__error", role: "status" }, t("highlights.broken")) : null,
            h(
              "div",
              { class: "ct-highlights__bottom" },
              target,
              h(
                "div",
                { class: "ct-highlights__colors", role: "group", "aria-label": t("highlights.color") },
                HIGHLIGHT_COLORS.map((c) =>
                  h("button", {
                    type: "button",
                    class: "ct-highlights__swatch",
                    "data-hl": c,
                    "aria-pressed": String(c === rule.color),
                    "aria-label": t(COLOR_LABELS[c]),
                    title: t(COLOR_LABELS[c]),
                    onclick: () => patch(i, { color: c }),
                  }),
                ),
              ),
              checkItem({ checked: rule.bold === true, label: t("highlights.bold"), onclick: () => patch(i, { bold: !rule.bold }) }),
            ),
          );
        }),
      ),
      h(
        "div",
        { class: "ct-rules__actions" },
        h("button", { type: "button", class: "ct-button", disabled: rules.length >= MAX_HIGHLIGHTS, title: rules.length >= MAX_HIGHLIGHTS ? t("highlights.limit", { count: MAX_HIGHLIGHTS }) : undefined, onclick: () => void add() }, icon("plus"), t("highlights.add")),
        rules.length ? h("button", { type: "button", class: "ct-link-button", onclick: () => change([]) }, t("highlights.clear")) : null,
      ),
    );
  };
  draw();
  openDialog(t("highlights.title"), box);
}
