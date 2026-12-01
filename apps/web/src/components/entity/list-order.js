// The order of a list field (ADR-0043): a sheet with the list's links, moved by dragging the handle (mouse, pen or
// finger) or with the up / down buttons (keyboard, small screens), and removed with ×. Each change is a computed
// `move` / `remove` on the current list, so it lands even when someone else changed the list meanwhile; the sheet then
// reads the list again.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { links, NAMES_EVENT } from "../../lib/links.js";
import { isScreenable, itemsOf, listUpdate, moveChange, screenHref } from "../../lib/playlists.js";
import { icon } from "../../ui/icons.js";
import { openSheet } from "../../ui/sheet.js";
import { showError } from "../../ui/toast.js";

/**
 * @param {{ schema: import("../../lib/schema.js").Schema, record: { type: string, id: number, fields: Record<string, unknown> },
 *   field: import("../../lib/schema.js").Field, editable: boolean }} o
 */
export function openListOrder(o) {
  const ref = { type: o.record.type, id: o.record.id };
  let items = itemsOf(o.record.fields[o.field.key]);
  let busy = false;
  const listEl = h("ol", { class: "ct-list-order" });
  const status = h("p", { class: "ct-muted ct-list-order__status", role: "status" });
  const screenable = isScreenable(o.schema, o.field);
  links.setTypes(o.schema.entityTypes);

  const reload = async () => {
    const record = await api("GET", `/records/${encodeURIComponent(ref.type)}/${ref.id}`);
    items = itemsOf(record.fields?.[o.field.key]);
    draw();
  };
  const change = async (/** @type {Record<string, unknown>} */ c) => {
    if (busy) return;
    busy = true;
    listEl.setAttribute("aria-busy", "true");
    try {
      await api("POST", "/bulk/update", listUpdate(ref, o.field.key, c));
      await reload();
    } catch (e) {
      showError(e);
    } finally {
      busy = false;
      listEl.removeAttribute("aria-busy");
    }
  };
  const move = (/** @type {number} */ from, /** @type {number} */ to) => {
    const c = moveChange(items, from, to);
    if (!c) return;
    // Shown at once; the server's list follows.
    const [item] = items.splice(from, 1);
    items.splice(to, 0, /** @type {any} */ (item));
    draw();
    void change(c).then(() => focusRow(to));
  };
  const focusRow = (/** @type {number} */ i) => /** @type {HTMLElement | null} */ (listEl.children[i]?.querySelector(".ct-list-order__name"))?.focus();

  /** Dragging a row by its handle: the row follows the pointer; where it is let go is its new place. */
  const drag = (/** @type {PointerEvent} */ e, /** @type {number} */ from) => {
    if (busy || e.button > 0) return;
    e.preventDefault();
    const grip = /** @type {HTMLElement} */ (e.currentTarget);
    const row = /** @type {HTMLElement} */ (grip.closest("li"));
    const rows = /** @type {HTMLElement[]} */ ([...listEl.children]);
    const tops = rows.map((r) => r.getBoundingClientRect());
    const startY = e.clientY;
    let to = from;
    grip.setPointerCapture(e.pointerId);
    row.classList.add("ct-list-order__row--drag");
    const onMove = (/** @type {PointerEvent} */ ev) => {
      const dy = ev.clientY - startY;
      row.style.transform = `translateY(${dy}px)`;
      const y = (tops[from]?.top ?? 0) + (tops[from]?.height ?? 0) / 2 + dy;
      // Where it goes in: before the first row whose middle is below the pointer (the end when none is).
      let at = tops.findIndex((r) => y < r.top + r.height / 2);
      if (at < 0) at = rows.length;
      // Its place once taken out of the list.
      to = at > from ? at - 1 : at;
      rows.forEach((r, i) => r.classList.toggle("ct-list-order__row--mark", to !== from && i === at));
      rows.at(-1)?.classList.toggle("ct-list-order__row--mark-end", to !== from && at === rows.length);
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
      row.style.transform = "";
      row.classList.remove("ct-list-order__row--drag");
      for (const r of rows) r.classList.remove("ct-list-order__row--mark", "ct-list-order__row--mark-end");
      move(from, to);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  };

  const draw = () => {
    status.textContent = t("listOrder.count", { count: items.length });
    render(
      listEl,
      items.map((item, i) =>
        h(
          "li",
          { class: "ct-list-order__row" },
          o.editable
            ? h("button", { type: "button", class: "ct-tool ct-list-order__grip", "data-no-pan": "", title: t("listOrder.drag"), "aria-label": t("listOrder.drag"), onpointerdown: /** @type {EventListener} */ ((/** @type {PointerEvent} */ e) => drag(e, i)) }, icon("grip"))
            : null,
          h("span", { class: "ct-list-order__n ct-mono" }, String(i + 1)),
          screenable
            ? h("a", { class: "ct-list-order__name", href: screenHref(ref, o.field.key, item) }, links.name(item) ?? `#${item.id}`)
            : h("span", { class: "ct-list-order__name", tabindex: "-1" }, links.name(item) ?? `#${item.id}`),
          o.editable
            ? [
                h("button", { type: "button", class: "ct-tool", disabled: i === 0, title: t("listOrder.up"), "aria-label": t("listOrder.up"), onclick: () => move(i, i - 1) }, icon("arrow-up")),
                h("button", { type: "button", class: "ct-tool", disabled: i === items.length - 1, title: t("listOrder.down"), "aria-label": t("listOrder.down"), onclick: () => move(i, i + 1) }, icon("arrow-down")),
                h("button", { type: "button", class: "ct-tool", title: t("listOrder.remove"), "aria-label": t("listOrder.remove"), onclick: () => void change({ remove: [item] }) }, icon("x")),
              ]
            : null,
        ),
      ),
    );
  };
  const onNames = () => draw();
  links.addEventListener(NAMES_EVENT, onNames);
  draw();
  openSheet({
    label: t("listOrder.title", { field: o.field.label }),
    content: h(
      "div",
      { class: "ct-list-order__wrap" },
      h("h2", { class: "ct-list-order__title" }, t("listOrder.title", { field: o.field.label })),
      screenable && items.length ? h("a", { class: "ct-button ct-button--primary ct-list-order__play", href: screenHref(ref, o.field.key) }, icon("play"), t("screen.play")) : null,
      status,
      listEl,
    ),
    onClose: () => links.removeEventListener(NAMES_EVENT, onNames),
  });
}
