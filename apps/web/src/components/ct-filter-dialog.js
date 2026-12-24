// Filter builder: nested "all / any" groups of conditions in the shared filter language (ADR-0006, ADR-0026).

import { DATE_UNITS } from "/shared/filter/dates.ts";
import { COUNT_OPS, OPERATORS_BY_TYPE, RELATED_MATCHES } from "/shared/filter/types.ts";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { relatedLinks } from "../lib/automation.js";
import { h, render } from "../lib/dom.js";
import { cleanFilter, defaultValue, formatInput, isMyProjects, MY_PROJECTS, parseInput, takesMyProjects, valueKind } from "../lib/filter-editor.js";
import { choicesOf } from "../lib/schema.js";
import { onSessionChange } from "../lib/session.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {{ field: string, op: string, value?: any }} Cond
 * @typedef {{ and: Node[] } | { or: Node[] }} Group
 * @typedef {Cond | Group | Record<string, any>} Node
 */

/** @type {Record<string, string>} */
export const OP_LABELS = {
  is: "filter.op.is",
  is_not: "filter.op.isNot",
  in: "filter.op.in",
  not_in: "filter.op.notIn",
  contains: "filter.op.contains",
  not_contains: "filter.op.notContains",
  contains_any: "filter.op.containsAny",
  starts_with: "filter.op.startsWith",
  ends_with: "filter.op.endsWith",
  gt: "filter.op.gt",
  gte: "filter.op.gte",
  lt: "filter.op.lt",
  lte: "filter.op.lte",
  between: "filter.op.between",
  is_null: "filter.op.isNull",
  is_not_null: "filter.op.isNotNull",
  in_last: "filter.op.inLast",
  not_in_last: "filter.op.notInLast",
  in_next: "filter.op.inNext",
  not_in_next: "filter.op.notInNext",
  in_calendar: "filter.op.inCalendar",
  not_in_calendar: "filter.op.notInCalendar",
  type_is: "filter.op.typeIs",
  type_is_not: "filter.op.typeIsNot",
};

/** @type {Record<string, string>} */
const UNIT_LABELS = { day: "filter.unit.day", week: "filter.unit.week", month: "filter.unit.month", year: "filter.unit.year" };
/** @type {Record<string, string>} */
const OFFSET_LABELS = { "-1": "filter.calendar.last", "0": "filter.calendar.this", "1": "filter.calendar.next" };

/**
 * The number of conditions in a filter, for "3 conditions" on a button.
 * @param {any} node
 * @returns {number}
 */
const countConditions = (node) => {
  if (!node || typeof node !== "object") return 0;
  const list = Array.isArray(node.and) ? node.and : Array.isArray(node.or) ? node.or : null;
  return list ? list.reduce((/** @type {number} */ n, /** @type {any} */ c) => n + countConditions(c), 0) : 1;
};

/** The project type (ADR-0022): links to it and its own id take "my projects". */
const PROJECT_KEY = "project";

/** Records offered for link conditions, by type, loaded once per page. @type {Map<string, Promise<{ value: string, label: string }[]>>} */
const linkOptions = new Map();
onSessionChange(() => linkOptions.clear());

/**
 * @param {Schema} schema
 * @param {string} type
 */
function loadLinkOptions(schema, type) {
  let found = linkOptions.get(type);
  if (!found) {
    const display = schema.entityTypes.find((x) => x.key === type)?.displayField ?? null;
    found = api("POST", "/query", { type, limit: 500, ...(display ? { sort: [{ field: display, dir: "asc" }] } : {}) }).then(
      (/** @type {{ records: { id: number, fields: Record<string, any> }[] }} */ data) =>
        data.records.map((r) => ({ value: `${type}:${r.id}`, label: String((display && r.fields[display]) || `#${r.id}`) })),
      () => [],
    );
    linkOptions.set(type, found);
  }
  return found;
}

/**
 * Opens the builder. Resolves with the new filter (null for none), or undefined when cancelled. With `related`
 * (automation rules, ADR-0087) groups also take conditions on related records ("all its tasks are Final").
 * @param {{ schema: Schema, type: EntityType, filter: any, related?: boolean }} options
 * @returns {Promise<any>}
 */
export function editFilter({ schema, type, filter, related = false }) {
  const links = related ? relatedLinks(schema, type.key) : [];
  // The type's own fields first, built-in ones (id, created, updated, project) after them.
  const fields = type.fields
    .filter((f) => OPERATORS_BY_TYPE[/** @type {keyof typeof OPERATORS_BY_TYPE} */ (f.type)])
    .sort((a, b) => Number(a.builtin) - Number(b.builtin));
  const fieldOf = (/** @type {string} */ key) => fields.find((f) => f.key === key);
  /** @type {Group} */
  const root = filter && (Array.isArray(filter.and) || Array.isArray(filter.or)) ? structuredClone(filter) : { and: filter ? [structuredClone(filter)] : [] };

  const dialog = h("dialog", { class: "ct-dialog ct-filter", "aria-labelledby": "ct-filter-title" });
  const body = h("div", { class: "ct-dialog__body" });

  /** @param {Group} group */
  const itemsOf = (group) => ("and" in group ? group.and : group.or);

  /** @param {string} key */
  const newCondition = (key) => {
    const field = /** @type {Field} */ (fieldOf(key));
    const op = OPERATORS_BY_TYPE[/** @type {keyof typeof OPERATORS_BY_TYPE} */ (field.type)][0] ?? "is";
    return { field: key, op, value: defaultValue(valueKind(field.type, op)) };
  };

  const redraw = () => render(body, drawGroup(root, null));

  /**
   * @param {Group} group
   * @param {Group | null} parent
   * @returns {HTMLElement}
   */
  const drawGroup = (group, parent) => {
    const items = itemsOf(group);
    const mode = h(
      "select",
      {
        class: "ct-input ct-filter__mode",
        "aria-label": t("filter.match"),
        onchange: (e) => {
          const next = /** @type {HTMLSelectElement} */ (e.target).value;
          const list = itemsOf(group);
          if (next === "or" && "and" in group) {
            delete (/** @type {any} */ (group).and);
            /** @type {any} */ (group).or = list;
          } else if (next === "and" && "or" in group) {
            delete (/** @type {any} */ (group).or);
            /** @type {any} */ (group).and = list;
          }
        },
      },
      h("option", { value: "and", selected: "and" in group }, t("filter.all")),
      h("option", { value: "or", selected: "or" in group }, t("filter.any")),
    );
    const first = fields.find((f) => !f.builtin) ?? fields[0];
    return h(
      "fieldset",
      { class: parent ? "ct-filter__group ct-filter__group--nested" : "ct-filter__group" },
      h(
        "div",
        { class: "ct-filter__group-head" },
        h("span", {}, t("filter.matchPrefix")),
        mode,
        h("span", {}, t("filter.matchSuffix")),
        parent
          ? h(
              "button",
              {
                type: "button",
                class: "ct-button ct-button--quiet ct-filter__remove",
                "aria-label": t("filter.removeGroup"),
                onclick: () => {
                  const list = itemsOf(parent);
                  list.splice(list.indexOf(group), 1);
                  redraw();
                },
              },
              "✕",
            )
          : null,
      ),
      items.length === 0 && !parent ? h("p", { class: "ct-muted" }, t("filter.empty")) : null,
      items.map((item) =>
        "and" in item || "or" in item
          ? drawGroup(/** @type {Group} */ (item), group)
          : "field" in item && fieldOf(item.field)
            ? drawCondition(/** @type {Cond} */ (item), group)
            : "related" in item && links.some((l) => l.value === item.related)
              ? drawRelated(item, group)
              : drawOpaque(item, group),
      ),
      h(
        "div",
        { class: "ct-filter__add" },
        first
          ? h(
              "button",
              {
                type: "button",
                class: "ct-button",
                onclick: () => {
                  items.push(newCondition(first.key));
                  redraw();
                },
              },
              t("filter.addCondition"),
            )
          : null,
        first
          ? h(
              "button",
              {
                type: "button",
                class: "ct-button ct-button--quiet",
                onclick: () => {
                  items.push({ [("and" in group) ? "or" : "and"]: [newCondition(first.key)] });
                  redraw();
                },
              },
              t("filter.addGroup"),
            )
          : null,
        links[0]
          ? h(
              "button",
              {
                type: "button",
                class: "ct-button ct-button--quiet",
                onclick: () => {
                  items.push({ related: links[0]?.value, match: "any" });
                  redraw();
                },
              },
              t("filter.addRelated"),
            )
          : null,
      ),
    );
  };

  /**
   * Related records (ADR-0087): which link, any / all / none of them or how many, and a condition on them edited in a
   * builder of their own.
   * @param {Record<string, any>} node
   * @param {Group} group
   */
  const drawRelated = (node, group) => {
    const link = links.find((l) => l.value === node.related);
    const other = schema.entityTypes.find((x) => x.key === link?.type);
    const mode = node.count ? "count" : (node.match ?? "any");
    const where = node.where ? countConditions(node.where) : 0;
    return h(
      "div",
      { class: "ct-filter__row ct-filter__row--related" },
      h(
        "select",
        {
          class: "ct-input",
          "aria-label": t("filter.relatedLink"),
          onchange: (e) => {
            node.related = /** @type {HTMLSelectElement} */ (e.target).value;
            // A condition on the other type's fields does not carry over to another type.
            if (links.find((l) => l.value === node.related)?.type !== link?.type) delete node.where;
            redraw();
          },
        },
        links.map((l) => h("option", { value: l.value, selected: l.value === node.related }, l.label)),
      ),
      h(
        "select",
        {
          class: "ct-input",
          "aria-label": t("filter.relatedMatch"),
          onchange: (e) => {
            const next = /** @type {HTMLSelectElement} */ (e.target).value;
            if (next === "count") {
              delete node.match;
              node.count = { op: "gte", value: 1 };
            } else {
              delete node.count;
              node.match = next;
            }
            redraw();
          },
        },
        [...RELATED_MATCHES, "count"].map((m) => h("option", { value: m, selected: m === mode }, t(`filter.related.${m}`))),
      ),
      node.count
        ? h(
            "div",
            { class: "ct-filter__inline" },
            h(
              "select",
              { class: "ct-input", "aria-label": t("filter.operator"), onchange: (e) => (node.count.op = /** @type {HTMLSelectElement} */ (e.target).value) },
              COUNT_OPS.map((op) => h("option", { value: op, selected: op === node.count.op }, t(OP_LABELS[op] ?? op))),
            ),
            h("input", {
              class: "ct-input ct-filter__number",
              type: "number",
              min: "0",
              step: "1",
              "aria-label": t("filter.amount"),
              value: String(node.count.value ?? 0),
              oninput: (e) => (node.count.value = Math.max(0, Math.trunc(Number(/** @type {HTMLInputElement} */ (e.target).value) || 0))),
            }),
          )
        : null,
      other
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button",
              onclick: async () => {
                const next = await editFilter({ schema, type: other, filter: node.where ?? null, related: true });
                if (next === undefined) return;
                if (next === null) delete node.where;
                else node.where = next;
                redraw();
              },
            },
            where ? t("filter.relatedWhere", { count: where }) : t("filter.relatedWhereNone"),
          )
        : null,
      removeButton(node, group),
    );
  };

  /**
   * A node the builder does not edit (not, search): shown as text, removable.
   * @param {Node} item
   * @param {Group} group
   */
  const drawOpaque = (item, group) =>
    h(
      "div",
      { class: "ct-filter__row" },
      h("code", { class: "ct-filter__opaque" }, JSON.stringify(item)),
      removeButton(item, group),
    );

  /**
   * @param {Node} item
   * @param {Group} group
   */
  const removeButton = (item, group) =>
    h(
      "button",
      {
        type: "button",
        class: "ct-button ct-button--quiet ct-filter__remove",
        "aria-label": t("filter.removeCondition"),
        onclick: () => {
          const list = itemsOf(group);
          list.splice(list.indexOf(item), 1);
          redraw();
        },
      },
      "✕",
    );

  /**
   * @param {Cond} cond
   * @param {Group} group
   */
  const drawCondition = (cond, group) => {
    const field = /** @type {Field} */ (fieldOf(cond.field));
    const ops = OPERATORS_BY_TYPE[/** @type {keyof typeof OPERATORS_BY_TYPE} */ (field.type)];
    const fieldSelect = h(
      "select",
      {
        class: "ct-input",
        "aria-label": t("filter.field"),
        onchange: (e) => {
          Object.assign(cond, newCondition(/** @type {HTMLSelectElement} */ (e.target).value));
          redraw();
        },
      },
      fields.map((f) => h("option", { value: f.key, selected: f.key === cond.field }, f.label)),
    );
    const opSelect = h(
      "select",
      {
        class: "ct-input",
        "aria-label": t("filter.operator"),
        onchange: (e) => {
          const op = /** @type {HTMLSelectElement} */ (e.target).value;
          const before = valueKind(field.type, cond.op);
          const after = valueKind(field.type, op);
          cond.op = op;
          // Keep the value when the new operator takes the same kind of value ("my projects" only with in / not in).
          if (JSON.stringify(before) !== JSON.stringify(after) || (isMyProjects(cond.value) && !takesMyProjects(op))) cond.value = defaultValue(after);
          redraw();
        },
      },
      ops.map((op) => h("option", { value: op, selected: op === cond.op }, t(OP_LABELS[op] ?? op))),
    );
    return h(
      "div",
      { class: "ct-filter__row" },
      fieldSelect,
      opSelect,
      h("div", { class: "ct-filter__value" }, drawValue(field, cond)),
      removeButton(cond, group),
    );
  };

  /**
   * @param {Field} field
   * @param {Cond} cond
   * @returns {HTMLElement | null}
   */
  const drawValue = (field, cond) => {
    const kind = valueKind(field.type, cond.op);
    switch (kind.kind) {
      case "none":
        return null;
      case "relative":
        return h(
          "div",
          { class: "ct-filter__inline" },
          h("input", {
            class: "ct-input ct-filter__number",
            type: "number",
            min: "0",
            step: "1",
            "aria-label": t("filter.amount"),
            value: String(cond.value?.n ?? 7),
            oninput: (e) => {
              const n = Number(/** @type {HTMLInputElement} */ (e.target).value);
              cond.value = { ...cond.value, n: Number.isInteger(n) && n >= 0 ? n : 0 };
            },
          }),
          unitSelect(cond),
        );
      case "calendar":
        return h(
          "div",
          { class: "ct-filter__inline" },
          h(
            "select",
            {
              class: "ct-input",
              "aria-label": t("filter.period"),
              onchange: (e) => (cond.value = { ...cond.value, offset: Number(/** @type {HTMLSelectElement} */ (e.target).value) }),
            },
            ["-1", "0", "1"].map((o) => h("option", { value: o, selected: String(cond.value?.offset ?? 0) === o }, t(OFFSET_LABELS[o] ?? o))),
          ),
          unitSelect(cond),
        );
      case "types":
        return checkboxes(
          (field.targets ?? []).map((key) => ({ value: key, label: schema.entityTypes.find((x) => x.key === key)?.label ?? key })),
          cond,
        );
      case "list": {
        if (kind.input === "choice") return checkboxes(choicesOf(schema, field).map((c) => ({ value: c.key, label: c.label ?? c.key })), cond);
        if (kind.input === "link") return linkSelect(field, cond, true);
        const mine = isMyProjects(cond.value);
        const list = h("input", {
          class: "ct-input",
          "aria-label": t("filter.values"),
          placeholder: t("filter.commaSeparated"),
          disabled: mine,
          value: Array.isArray(cond.value) ? cond.value.map((v) => formatInput(kind.input, v)).join(", ") : "",
          oninput: (e) => {
            // A duration may hold a decimal comma ("1,5h"): it does not separate items.
            const parts = /** @type {HTMLInputElement} */ (e.target).value.split(kind.input === "duration" ? /(?<!\d),|,(?!\d)/ : ",");
            cond.value = parts.map((p) => parseInput(kind.input, p)).filter((v) => v !== null);
          },
        });
        // A project's id may be "my projects" (ADR-0022): the projects the reader is a member of.
        if (!(type.key === PROJECT_KEY && field.key === "id" && takesMyProjects(cond.op))) return list;
        return h(
          "div",
          { class: "ct-filter__inline" },
          list,
          h(
            "label",
            { class: "ct-check" },
            h("input", {
              type: "checkbox",
              checked: mine,
              onchange: (e) => {
                cond.value = /** @type {HTMLInputElement} */ (e.target).checked ? { myProjects: true } : [];
                redraw();
              },
            }),
            t("filter.myProjects"),
          ),
        );
      }
      case "range":
        return h(
          "div",
          { class: "ct-filter__inline" },
          scalarInput(field, kind.input, cond.value?.[0], (v) => (cond.value = [v, cond.value?.[1] ?? null]), t("filter.from")),
          scalarInput(field, kind.input, cond.value?.[1], (v) => (cond.value = [cond.value?.[0] ?? null, v]), t("filter.to")),
        );
      default:
        if (kind.input === "link") return linkSelect(field, cond, false);
        return scalarInput(field, kind.input, cond.value, (v) => (cond.value = v), t("filter.value"));
    }
  };

  /** @param {Cond} cond */
  const unitSelect = (cond) =>
    h(
      "select",
      {
        class: "ct-input",
        "aria-label": t("filter.unit"),
        onchange: (e) => (cond.value = { ...cond.value, unit: /** @type {HTMLSelectElement} */ (e.target).value }),
      },
      DATE_UNITS.map((u) => h("option", { value: u, selected: (cond.value?.unit ?? "day") === u }, t(UNIT_LABELS[u] ?? u))),
    );

  /**
   * @param {{ value: string, label: string }[]} options
   * @param {Cond} cond
   */
  const checkboxes = (options, cond) => {
    const chosen = new Set((Array.isArray(cond.value) ? cond.value : []).map(String));
    return h(
      "div",
      { class: "ct-filter__checks" },
      options.map((o) =>
        h(
          "label",
          { class: "ct-check" },
          h("input", {
            type: "checkbox",
            checked: chosen.has(o.value),
            onchange: (e) => {
              if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(o.value);
              else chosen.delete(o.value);
              cond.value = options.filter((x) => chosen.has(x.value)).map((x) => x.value);
            },
          }),
          o.label,
        ),
      ),
    );
  };

  /**
   * @param {Field} field
   * @param {import("../lib/filter-editor.js").InputKind} input
   * @param {unknown} value
   * @param {(v: unknown) => void} set
   * @param {string} label
   */
  const scalarInput = (field, input, value, set, label) => {
    if (input === "choice") {
      return h(
        "select",
        { class: "ct-input", "aria-label": label, onchange: (e) => set(/** @type {HTMLSelectElement} */ (e.target).value || null) },
        h("option", { value: "" }, "—"),
        choicesOf(schema, field).map((c) => h("option", { value: c.key, selected: c.key === value }, c.label ?? c.key)),
      );
    }
    if (input === "bool") {
      return h(
        "select",
        { class: "ct-input", "aria-label": label, onchange: (e) => set(/** @type {HTMLSelectElement} */ (e.target).value === "true") },
        h("option", { value: "true", selected: value !== false }, t("filter.yes")),
        h("option", { value: "false", selected: value === false }, t("filter.no")),
      );
    }
    /** @type {Record<string, string>} */
    const types = { number: "number", date: "date", datetime: "datetime-local", text: "text" };
    return h("input", {
      class: "ct-input",
      type: types[input] ?? "text",
      step: input === "number" ? "any" : null,
      placeholder: input === "duration" ? t("field.durationHint") : null,
      "aria-label": label,
      value: formatInput(input, value),
      oninput: (e) => set(parseInput(input, /** @type {HTMLInputElement} */ (e.target).value)),
    });
  };

  /**
   * A select of records of the field's target types, with "Me" for links to people.
   * @param {Field} field
   * @param {Cond} cond
   * @param {boolean} multiple
   */
  const linkSelect = (field, cond, multiple) => {
    const current = (multiple ? (Array.isArray(cond.value) ? cond.value : [cond.value]) : [cond.value]).filter(Boolean).map((v) => formatInput("link", v));
    // "My projects" is a whole list value (ADR-0022): chosen, it replaces the picked records.
    const mine = multiple && takesMyProjects(cond.op) && (field.targets ?? []).includes(PROJECT_KEY);
    const select = h("select", {
      class: "ct-input",
      multiple,
      "aria-label": t("filter.value"),
      onchange: () => {
        const values = [...select.selectedOptions].map((o) => parseInput("link", o.value)).filter((v) => v !== null);
        const chosenMine = values.find(isMyProjects);
        cond.value = multiple ? (chosenMine ?? values) : (values[0] ?? null);
        if (chosenMine) for (const o of select.options) o.selected = o.value === MY_PROJECTS;
      },
    });
    const fill = (/** @type {{ value: string, label: string }[]} */ options) =>
      render(
        select,
        multiple ? null : h("option", { value: "" }, "—"),
        (field.targets ?? []).includes("person") ? h("option", { value: "me", selected: current.includes("me") }, t("filter.me")) : null,
        mine ? h("option", { value: MY_PROJECTS, selected: current.includes(MY_PROJECTS) }, t("filter.myProjects")) : null,
        options.map((o) => h("option", { value: o.value, selected: current.includes(o.value) }, o.label)),
      );
    fill([]);
    Promise.all((field.targets ?? []).map((target) => loadLinkOptions(schema, target))).then((lists) => fill(lists.flat()));
    return select;
  };

  return new Promise((resolve) => {
    /** @type {any} */
    let result;
    const close = (/** @type {any} */ value) => {
      result = value;
      dialog.close();
    };
    const typeOf = (/** @type {string} */ key) => fieldOf(key)?.type;
    render(
      dialog,
      h(
        "form",
        {
          method: "dialog",
          class: "ct-dialog__form",
          onsubmit: (e) => {
            e.preventDefault();
            close(cleanFilter(root, typeOf));
          },
        },
        h("h2", { class: "ct-dialog__title", id: "ct-filter-title" }, t("filter.title")),
        body,
        h(
          "div",
          { class: "ct-dialog__actions" },
          h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => close(null) }, t("filter.clear")),
          h("span", { class: "ct-dialog__spacer" }),
          h("button", { type: "button", class: "ct-button", onclick: () => close(undefined) }, t("dialog.cancel")),
          h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("filter.apply")),
        ),
      ),
    );
    redraw();
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
