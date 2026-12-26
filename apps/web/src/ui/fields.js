// The field registry (ADR-0034): how each schema field type is shown and edited. The table, cards, inspector, record
// page and bulk edit all go through here, so a new field type needs one entry in this file.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { parseFieldText } from "../lib/field-input.js";
import { durationText } from "../lib/duration.js";
import { formatValue } from "../lib/format.js";
import { links } from "../lib/links.js";
import { amountState, isReadOnlyField } from "../lib/money.js";
import { recordHref } from "../lib/record-paths.js";
import { choicesOf } from "../lib/schema.js";
import { chip } from "./controls.js";
import { drillKind, drillable } from "../lib/query-drill.js";
import { icon } from "./icons.js";
import { openMenu, openPopover } from "./popover.js";
import { showError } from "./toast.js";

/**
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/live-view.js").RecordData} RecordData
 * @typedef {{ schema: Schema, projectId: number | null,
 *   save?: ((record: RecordData, field: Field, value: unknown) => Promise<boolean>) | undefined,
 *   editStart?: (() => void) | undefined, editEnd?: (() => void) | undefined,
 *   linkPicture?: ((record: RecordData, field: Field) => { url?: string } | null | undefined) | undefined,
 *   drill?: ((record: RecordData, field: Field) => void) | undefined }} FieldContext
 *   `linkPicture`: the thumbnail of the record a query field's latest-record link points at (ADR-0097), when fetched
 *   `drill`: opens the records behind a query field's value (ADR-0104); with it such values are buttons
 */

/** Files are uploaded, and day ranges (ADR-0071) are edited on the Gantt. */
const NOT_EDITABLE_TYPES = new Set(["file", "image", "date_ranges", "link_terms"]);
/** Types drawn monospaced: timecode and color codes only; the rest is proportional (plan A2). */
const MONO_TYPES = new Set(["timecode", "color"]);
/** Types drawn with figures of equal width, so numbers and dates line up in a column. */
const NUMBER_TYPES = new Set(["number", "percent", "duration", "currency", "date", "datetime"]);

/**
 * Whether the reader gets an editor for the field: not built-in, a type edited in place, and allowed by their role
 * (`editable` from the server, rule 3; absent in schemas from before it, where the server still refuses the write).
 * @param {Field} field
 */
export function isEditable(field) {
  return !field.builtin && !NOT_EDITABLE_TYPES.has(field.type) && field.editable !== false;
}

/**
 * The small "ƒ" beside a formula field's label (ADR-0093): why its cells cannot be edited. Null for other fields.
 * @param {Field} field
 */
export function formulaMarker(field) {
  if (!field.formula && typeof field.settings?.formula !== "string") return null;
  return h("span", { class: "ct-formula-marker", title: t("formulaField.marker"), "aria-label": t("formulaField.marker"), role: "img" }, "ƒ");
}

/**
 * The value as plain text.
 * @param {Schema} schema
 * @param {Field} field
 * @param {unknown} value
 */
export function fieldText(schema, field, value) {
  return formatValue(field, value, {
    choices: field.type === "status" || field.type === "enum" || field.type === "multi_enum" ? choicesOf(schema, field) : undefined,
    linkName: (ref) => links.name(ref),
  });
}

/**
 * The value as an element: choices as chips in their color, links as links.
 * @param {Field} field
 * @param {RecordData} record
 * @param {FieldContext} ctx
 * @returns {Node | string}
 */
export function fieldView(field, record, ctx) {
  const view = valueView(field, record, ctx);
  const drill = ctx.drill;
  if (!drill || !drillable(field, record.fields[field.key])) return view;
  // A value that is itself a link (a url or email) keeps its link: a button must not hold one.
  if (view instanceof Element && (view.matches("a, button") || view.querySelector("a, button"))) return view;
  // A query field's value opens the records it is computed from (ADR-0104), or for latest the record itself.
  const label = t(drillKind(field) === "record" ? "drill.openRecord" : "drill.open", { field: field.label });
  return h(
    "button",
    {
      type: "button",
      class: "ct-field__drill",
      title: label,
      "aria-label": `${field.label}: ${fieldText(ctx.schema, field, record.fields[field.key])}. ${label}`,
      onclick: (/** @type {Event} */ e) => {
        e.stopPropagation();
        drill(record, field);
      },
    },
    view,
  );
}

/**
 * The value as shown, without the drill-down button.
 * @param {Field} field
 * @param {RecordData} record
 * @param {FieldContext} ctx
 * @returns {Node | string}
 */
function valueView(field, record, ctx) {
  const value = record.fields[field.key];
  const { schema } = ctx;
  const editable = Boolean(ctx.save) && isEditable(field);
  switch (field.type) {
    case "status":
    case "enum": {
      const choice = choicesOf(schema, field).find((c) => c.key === value);
      const label = value ? (choice?.label ?? String(value)) : "—";
      if (!editable && !value) return "";
      /** @type {HTMLElement} */
      const el = chip({
        label,
        color: choice?.color,
        title: editable ? t("grid.change", { field: field.label }) : undefined,
        onclick: editable
          ? (e) => {
              e.stopPropagation();
              editField(el, field, record, ctx);
            }
          : undefined,
      });
      return el;
    }
    case "checkbox": {
      const box = icon(value ? "checked" : "unchecked", { class: value ? "ct-field__check ct-field__check--on" : "ct-field__check", size: 15 });
      if (!editable) return box;
      return h(
        "button",
        {
          type: "button",
          class: "ct-field__toggle",
          role: "checkbox",
          "aria-checked": String(Boolean(value)),
          "aria-label": field.label,
          onclick: (e) => {
            e.stopPropagation();
            void ctx.save?.(record, field, !value);
          },
        },
        box,
      );
    }
    case "entity": {
      if (!value) return "";
      // A query field's latest record (ADR-0097) shows its thumbnail beside its name when the view fetched it.
      const pic = field.computed ? ctx.linkPicture?.(record, field) : undefined;
      if (pic === undefined) return linkView(value, ctx, record);
      const ref = /** @type {{ type: string, id: number }} */ (value);
      const href = recordHref(ctx.schema, ref, ctx.projectId ?? record.projectId);
      return h(
        "span",
        { class: "ct-field__latest" },
        // The name is the link people and screen readers use; the picture is a second, mouse-only way in.
        h("a", { class: "ct-link-thumb", href, tabindex: "-1", "aria-hidden": "true" }, pic?.url ? h("img", { src: pic.url, alt: "", loading: "lazy", decoding: "async" }) : null),
        linkView(value, ctx, record),
      );
    }
    case "multi_entity": {
      const list = Array.isArray(value) ? value : [];
      return h(
        "span",
        { class: "ct-field__links" },
        list.slice(0, 4).map((ref, i) => [i ? ", " : null, linkView(ref, ctx, record)]).flat(),
        list.length > 4 ? h("span", { class: "ct-muted" }, ` +${list.length - 4}`) : null,
      );
    }
    case "tags":
      return h("span", { class: "ct-field__tags" }, (Array.isArray(value) ? value : []).map((v) => h("span", { class: "ct-tag" }, String(v))));
    case "multi_enum": {
      const choices = choicesOf(schema, field);
      return h(
        "span",
        { class: "ct-field__tags" },
        (Array.isArray(value) ? value : []).map((v) => {
          const c = choices.find((x) => x.key === v);
          return chip({ label: c?.label ?? String(v), color: c?.color, small: true });
        }),
      );
    }
    case "color": {
      if (typeof value !== "string") return "";
      const swatch = h("span", { class: "ct-swatch", "aria-hidden": "true" });
      swatch.style.background = value;
      return h("span", { class: "ct-mono" }, swatch, value);
    }
    case "url":
      return typeof value === "string" && /^https?:\/\//i.test(value) ? h("a", { href: value, target: "_blank", rel: "noopener noreferrer", class: "ct-link" }, value) : fieldText(schema, field, value);
    case "email":
      return typeof value === "string" && value ? h("a", { href: `mailto:${value}`, class: "ct-link" }, value) : "";
    case "currency":
      return moneyView(field, record, schema);
    case "percent": {
      const n = Number(value);
      if (value === null || value === undefined || value === "") return "";
      const bar = h("span", { class: "ct-field__bar-fill" });
      bar.style.width = `${Math.max(0, Math.min(100, n))}%`;
      return h("span", { class: "ct-field__percent ct-num" }, h("span", { class: "ct-field__bar", "aria-hidden": "true" }, bar), fieldText(schema, field, value));
    }
    default: {
      const text = fieldText(schema, field, value);
      if (MONO_TYPES.has(field.type)) return h("span", { class: "ct-mono" }, text);
      return NUMBER_TYPES.has(field.type) ? h("span", { class: "ct-num" }, text) : text;
    }
  }
}

/**
 * A money amount (ADR-0088), right-aligned by its column with tabular figures. A server-written amount (a time log's
 * cost, read-only) says so on hover; without a value it is pending while the record is fresh (the cost follower
 * writes it a moment later, as a realtime delta), then a dash that says no rate applied.
 * @param {Field} field
 * @param {RecordData} record
 * @param {Schema} schema
 * @returns {Node | string}
 */
function moneyView(field, record, schema) {
  const readOnly = isReadOnlyField(field);
  const s = amountState(field, record);
  if (s.state === "empty") return "";
  if (s.state === "value") {
    const text = fieldText(schema, field, record.fields[field.key]);
    return readOnly ? h("span", { class: "ct-num ct-field__computed", title: t("money.computedHint", { field: field.label }) }, text) : h("span", { class: "ct-num" }, text);
  }
  const none = () => h("span", { class: "ct-muted ct-field__no-rate", title: t("money.noRateHint") }, h("span", { "aria-hidden": "true" }, "—"), h("span", { class: "ct-visually-hidden" }, t("money.noRate")));
  if (s.state === "none") return none();
  const el = h("span", { class: "ct-field__pending", title: t("money.pendingHint"), role: "status" }, h("span", { class: "ct-field__spinner", "aria-hidden": "true" }), h("span", { class: "ct-visually-hidden" }, t("money.pending")));
  // Still empty when the wait is over: no rate applied. A delta with the cost redraws the cell before then.
  setTimeout(() => {
    if (el.isConnected) el.replaceWith(none());
  }, Math.max(0, (s.until ?? 0) - Date.now()));
  return el;
}

/**
 * @param {unknown} value
 * @param {FieldContext} ctx
 * @param {RecordData} record
 */
function linkView(value, ctx, record) {
  const ref = /** @type {{ type: string, id: number }} */ (value);
  return h("a", { class: "ct-link", href: recordHref(ctx.schema, ref, ctx.projectId ?? record.projectId) }, links.name(ref) ?? "…");
}

/**
 * Starts editing a field in the way that suits its type: a menu for choices, a picker for links, an input in place otherwise.
 * @param {HTMLElement} at the cell or chip to edit at
 * @param {Field} field
 * @param {RecordData} record
 * @param {FieldContext} ctx
 */
export function editField(at, field, record, ctx) {
  if (!ctx.save || !isEditable(field)) return;
  const save = ctx.save;
  const value = record.fields[field.key];
  const commit = (/** @type {unknown} */ next) => void save(record, field, next);
  switch (field.type) {
    case "checkbox":
      commit(!value);
      return;
    case "status":
    case "enum": {
      const choices = choicesOf(ctx.schema, field).filter((c) => !c.hidden || c.key === value);
      openMenu({
        anchor: at,
        items: [
          ...(field.required ? [] : [{ label: "—", active: value === null || value === undefined, onSelect: () => commit(null) }]),
          ...choices.map((c) => ({ label: c.label ?? c.key, ...(c.color ? { swatch: c.color } : {}), active: c.key === value, onSelect: () => c.key !== value && commit(c.key) })),
        ],
      });
      return;
    }
    case "multi_enum": {
      const chosen = new Set(Array.isArray(value) ? value : []);
      const before = [...chosen].join();
      openMenu({
        anchor: at,
        items: choicesOf(ctx.schema, field)
          .filter((c) => !c.hidden || chosen.has(c.key))
          .map((c) => ({
            label: c.label ?? c.key,
            checked: chosen.has(c.key),
            keepOpen: true,
            onSelect: () => {
              if (chosen.has(c.key)) chosen.delete(c.key);
              else chosen.add(c.key);
            },
          })),
        onClose: () => {
          if ([...chosen].join() !== before) commit([...chosen]);
        },
      });
      return;
    }
    case "entity":
    case "multi_entity":
      openLinkPicker(at, field, value, ctx, commit);
      return;
    default: {
      ctx.editStart?.();
      const finish = () => ctx.editEnd?.();
      const input = fieldInput(field, value, {
        commit: (next) => {
          finish();
          commit(next);
        },
        cancel: finish,
      });
      render(at, input);
      input.focus();
      if (input instanceof HTMLInputElement && input.type !== "date" && input.type !== "datetime-local") input.select();
    }
  }
}

/**
 * An input for a typed value. Enter commits, Escape cancels, leaving the input commits. Text left as it was counts as
 * cancelled, so opening a field cannot change it (a datetime shown to the minute would lose its seconds); text that
 * is not a value of the type cancels with a message.
 * @param {Field} field
 * @param {unknown} value
 * @param {{ commit: (value: unknown) => void, cancel: () => void, invalid?: () => void }} on `invalid` replaces the message
 *   shown for text that is not a value of the type (a form says it its own way)
 * @returns {HTMLInputElement | HTMLTextAreaElement}
 */
export function fieldInput(field, value, on) {
  let done = false;
  const finish = (/** @type {boolean} */ save) => {
    if (done) return;
    done = true;
    // An emptied number input and one holding text it cannot parse both report "", so compare validity too.
    const changed = input.value !== initial || (input instanceof HTMLInputElement && input.validity.badInput);
    if (!save || !changed) {
      on.cancel();
      return;
    }
    const parsed = readInput(field, input);
    if (parsed.ok) on.commit(parsed.value);
    else {
      // Never store what could not be read: the old value stays.
      on.cancel();
      if (on.invalid) on.invalid();
      else showError(t("field.invalid", { field: field.label }));
    }
  };
  const handlers = {
    onblur: () => finish(true),
    onkeydown: (/** @type {Event} */ e) => {
      const key = /** @type {KeyboardEvent} */ (e);
      if (key.key === "Escape") {
        key.stopPropagation();
        finish(false);
      } else if (key.key === "Enter" && (field.type !== "longtext" || key.ctrlKey || key.metaKey)) {
        key.preventDefault();
        finish(true);
      }
    },
    onclick: (/** @type {Event} */ e) => e.stopPropagation(),
    ondblclick: (/** @type {Event} */ e) => e.stopPropagation(),
  };
  const common = { class: "ct-input ct-field__input", "aria-label": field.label, ...handlers };
  /** @type {HTMLInputElement | HTMLTextAreaElement} */
  const input =
    field.type === "longtext"
      ? h("textarea", { ...common, rows: 3 })
      : h("input", {
          ...common,
          type: inputType(field.type),
          ...(field.type === "percent" ? { min: 0, max: 100 } : {}),
          ...(numberStep(field) ? { step: numberStep(field) } : {}),
          // A duration is typed as text ("1h 30m", "90m", "1:30:00"), so the hint says how.
          ...(field.type === "duration" ? { placeholder: t("field.durationHint"), autocomplete: "off", spellcheck: "false" } : {}),
        });
  const initial = writeInput(field, value);
  input.value = initial;
  return input;
}

/** @param {string} type */
function inputType(type) {
  switch (type) {
    case "number":
    case "percent":
    case "currency":
    case "timecode":
      return "number";
    case "date":
      return "date";
    case "datetime":
      return "datetime-local";
    case "email":
      return "email";
    case "url":
      return "url";
    default:
      return "text";
  }
}

/** @param {Field} field */
function numberStep(field) {
  if (field.type === "timecode") return "1";
  if (field.type === "number" || field.type === "currency" || field.type === "percent") return field.settings?.decimals === undefined ? "any" : String(10 ** -field.settings.decimals);
  return null;
}

/**
 * @param {Field} field
 * @param {unknown} value
 */
function writeInput(field, value) {
  if (value === null || value === undefined) return "";
  if (field.type === "tags") return Array.isArray(value) ? value.join(", ") : "";
  if (field.type === "duration") return durationText(value);
  if (field.type === "datetime") {
    const d = new Date(String(value));
    if (Number.isNaN(d.getTime())) return "";
    const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return String(value);
}

/**
 * What an input holds, as a value of the field's type (see lib/field-input.js).
 * @param {Field} field
 * @param {HTMLInputElement | HTMLTextAreaElement} input
 * @returns {import("../lib/field-input.js").ParsedInput}
 */
export function readInput(field, input) {
  return parseFieldText(field.type, input.value, { badInput: input instanceof HTMLInputElement && input.validity.badInput });
}

/**
 * A search box over the types a link field may point to.
 * @param {HTMLElement} anchor
 * @param {Field} field
 * @param {unknown} value
 * @param {FieldContext} ctx
 * @param {(value: unknown) => void} commit
 */
export function openLinkPicker(anchor, field, value, ctx, commit) {
  const multi = field.type === "multi_entity";
  /** @type {{ type: string, id: number }[]} */
  const chosen = multi ? (Array.isArray(value) ? [.../** @type {any[]} */ (value)] : []) : value ? [/** @type {any} */ (value)] : [];
  const before = JSON.stringify(chosen);
  const isChosen = (/** @type {{ type: string, id: number }} */ ref) => chosen.some((c) => c.type === ref.type && c.id === ref.id);
  const results = h("div", { class: "ct-picker-list" });
  /** @type {import("./popover.js").PopoverHandle | null} */
  let handle = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let asked = 0;
  const targets = (field.targets ?? []).map((key) => ctx.schema.entityTypes.find((x) => x.key === key)).filter((x) => x !== undefined);

  /** @param {string} q */
  const search = async (q) => {
    const ticket = ++asked;
    /** @type {{ label: string, ref: { type: string, id: number }, name: string }[]} */
    const found = [];
    await Promise.all(
      targets.map(async (type) => {
        const parts = [];
        if (type.projectScoped && ctx.projectId !== null) parts.push({ field: "project", op: "is", value: { type: "project", id: ctx.projectId } });
        if (q.trim()) parts.push({ search: q.trim() });
        const filter = parts.length > 1 ? { and: parts } : parts[0];
        const display = type.displayField;
        const { records } = await api("POST", "/query", { type: type.key, limit: 30, ...(filter ? { filter } : {}), ...(display ? { sort: [{ field: display, dir: "asc" }] } : {}) });
        for (const r of records) {
          const name = display && r.fields[display] ? String(r.fields[display]) : `#${r.id}`;
          links.remember(type.key, r.id, name);
          found.push({ label: type.label, ref: { type: type.key, id: r.id }, name });
        }
      }),
    ).catch(() => {});
    if (ticket !== asked) return;
    render(
      results,
      found.length ? null : h("p", { class: "ct-picker-list__empty ct-muted" }, t("grid.empty")),
      found.map((f) =>
        h(
          "button",
          {
            type: "button",
            class: `ct-menu__item${isChosen(f.ref) ? " ct-menu__item--active" : ""}`,
            onclick: (e) => {
              if (!multi) {
                chosen.splice(0, chosen.length, f.ref);
                handle?.close();
                return;
              }
              const i = chosen.findIndex((c) => c.type === f.ref.type && c.id === f.ref.id);
              if (i >= 0) chosen.splice(i, 1);
              else chosen.push(f.ref);
              /** @type {HTMLElement} */ (e.currentTarget).classList.toggle("ct-menu__item--active", isChosen(f.ref));
            },
          },
          multi ? icon(isChosen(f.ref) ? "checked" : "unchecked", { class: "ct-menu__check" }) : null,
          h("span", { class: "ct-menu__label" }, f.name),
          targets.length > 1 ? h("span", { class: "ct-menu__hint" }, f.label) : null,
        ),
      ),
    );
  };
  const box = h("input", {
    class: "ct-input",
    type: "search",
    placeholder: t("grid.search"),
    "aria-label": t("grid.search"),
    oninput: () => {
      clearTimeout(timer);
      timer = setTimeout(() => void search(box.value), 200);
    },
  });
  handle = openPopover({
    anchor,
    className: "ct-pop--picker",
    content: [
      box,
      results,
      h(
        "div",
        { class: "ct-picker-list__actions" },
        field.required
          ? null
          : h(
              "button",
              {
                type: "button",
                class: "ct-link-button",
                onclick: () => {
                  chosen.splice(0, chosen.length);
                  handle?.close();
                },
              },
              t("grid.clearValue"),
            ),
      ),
    ],
    onClose: () => {
      clearTimeout(timer);
      if (JSON.stringify(chosen) !== before) commit(multi ? chosen : (chosen[0] ?? null));
    },
  });
  box.focus();
  void search("");
}
