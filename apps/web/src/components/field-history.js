// A field's history on the record page (ADR-0068): who changed it, when, from what to what, newest first, from the
// activity feed (limited on the server to what the reader may see). Opened from the field's label.

import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { fieldHistory } from "../lib/field-history.js";
import { links } from "../lib/links.js";
import { icon } from "../ui/icons.js";
import { openPopover, placeAgain } from "../ui/popover.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").Field} Field
 */

const PAGE = 20;

/**
 * Whether the journal records a field's changes: every field but the built-in ones the server keeps itself (id and
 * the times); the project is journaled when a record moves.
 * @param {Field} field
 */
export function hasHistory(field) {
  return !field.builtin || field.key === "project";
}

/**
 * The button next to a field's label that opens its history.
 * @param {Schema} schema
 * @param {{ type: string, id: number }} record
 * @param {Field} field
 */
export function historyButton(schema, record, field) {
  const button = h(
    "button",
    {
      type: "button",
      class: "ct-tool ct-history-button",
      title: t("history.fieldTitle", { field: field.label }),
      "aria-label": t("history.fieldTitle", { field: field.label }),
      onclick: (/** @type {Event} */ e) => {
        e.stopPropagation();
        openFieldHistory(button, schema, record, field);
      },
    },
    icon("activity", { size: 12 }),
  );
  return button;
}

/**
 * @param {HTMLElement} anchor
 * @param {Schema} schema
 * @param {{ type: string, id: number }} record
 * @param {Field} field
 */
export function openFieldHistory(anchor, schema, record, field) {
  const list = h("ol", { class: "ct-history__list" });
  const status = h("p", { class: "ct-muted ct-history__state", role: "status" }, t("app.loading"));
  const more = h("button", { type: "button", class: "ct-button ct-button--quiet", hidden: true }, t("history.more"));
  const when = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" });
  /** @type {any[]} */
  let events = [];
  /** @type {number | null} */
  let before = null;
  const draw = () => {
    const rows = fieldHistory(events, field, schema, { linkName: (ref) => links.name(ref) });
    render(
      list,
      rows.map((r) =>
        h(
          "li",
          { class: "ct-history__row" },
          h("span", { class: "ct-history__meta ct-muted" }, `${r.who ?? t("history.server")} · ${when.format(new Date(r.at))}`),
          r.op === "create"
            ? h("span", {}, t("history.created", { value: r.after || "—" }))
            : r.op === "update"
              ? h("span", { class: "ct-history__change" }, h("span", { class: "ct-history__before" }, r.before || "—"), " → ", h("span", {}, r.after || "—"))
              : h("span", {}, t(`history.op.${r.op}`)),
        ),
      ),
    );
    status.textContent = rows.length ? "" : t("history.none");
    more.hidden = before === null;
    // The panel grew: it is placed again, so its rows and "Show older" stay inside the window.
    if (pop) placeAgain(pop, anchor);
  };
  const load = async () => {
    more.disabled = true;
    try {
      const q = new URLSearchParams({ type: record.type, id: String(record.id), field: field.key, limit: String(PAGE), ...(before ? { before: String(before) } : {}) });
      const page = await api("GET", `/activity?${q}`);
      events = [...events, ...(page.events ?? [])];
      before = page.nextBefore ?? null;
      draw();
    } catch (e) {
      status.textContent = t(errorMessageKey(e));
    } finally {
      more.disabled = false;
    }
  };
  more.addEventListener("click", () => void load());
  /** @type {import("../ui/popover.js").PopoverHandle | null} */
  let pop = null;
  pop = openPopover({
    anchor,
    className: "ct-pop--history",
    content: h("div", { class: "ct-history" }, h("h2", { class: "ct-history__title" }, t("history.fieldHeading", { field: field.label })), status, list, more),
  });
  void load();
}
