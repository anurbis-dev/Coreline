// Small reusable controls of the UI constructor (ADR-0034). Each returns an element and draws with the color tokens.

import { h } from "../lib/dom.js";
import { icon } from "./icons.js";

/**
 * A square button with an icon; the label is its tooltip and accessible name.
 * @param {{ icon: string, label: string, onclick?: (e: MouseEvent) => void, active?: boolean, class?: string, text?: string | null, haspopup?: boolean }} o
 * @returns {HTMLButtonElement}
 */
export function iconButton(o) {
  return h(
    "button",
    {
      type: "button",
      class: `ct-tool${o.active ? " ct-tool--active" : ""}${o.class ? ` ${o.class}` : ""}`,
      title: o.label,
      "aria-label": o.label,
      "aria-pressed": o.active === undefined ? null : String(o.active),
      "aria-haspopup": o.haspopup ? "true" : null,
      ...(o.onclick ? { onclick: /** @type {EventListener} */ (o.onclick) } : {}),
    },
    icon(o.icon),
    o.text ? h("span", { class: "ct-tool__text" }, o.text) : null,
  );
}

/**
 * A row with a check box drawn as an icon, for filter lists and field lists.
 * @param {{ checked: boolean, label: string, mono?: boolean, badge?: string | null, onclick: (e: MouseEvent) => void }} o
 */
export function checkItem(o) {
  return h(
    "button",
    { type: "button", class: "ct-check-item", role: "checkbox", "aria-checked": String(o.checked), onclick: /** @type {EventListener} */ (o.onclick) },
    icon(o.checked ? "checked" : "unchecked", { class: o.checked ? "ct-check-item__box ct-check-item__box--on" : "ct-check-item__box" }),
    h("span", { class: `ct-check-item__label${o.mono ? " ct-mono" : ""}` }, o.label),
    o.badge ? h("span", { class: "ct-check-item__badge ct-mono" }, o.badge) : null,
  );
}

/**
 * A section that folds, with a count of what is chosen inside.
 * @param {{ title: string, open: boolean, count?: number, onToggle: () => void, body: () => Node | Node[] | null }} o
 */
export function accordion(o) {
  const body = o.open ? o.body() : null;
  return h(
    "section",
    { class: "ct-accordion" },
    h(
      "button",
      { type: "button", class: "ct-accordion__head", "aria-expanded": String(o.open), onclick: o.onToggle },
      icon("chevron-down", { class: o.open ? "ct-accordion__arrow" : "ct-accordion__arrow ct-accordion__arrow--closed" }),
      h("span", { class: "ct-accordion__title" }, o.title),
      o.count ? h("span", { class: "ct-count ct-count--on" }, o.count) : null,
    ),
    body ? h("div", { class: "ct-accordion__body" }, body) : null,
  );
}

/**
 * A titled panel.
 * @param {string} title
 * @param {...(Node | Node[] | null)} body
 */
export function panel(title, ...body) {
  return h("section", { class: "ct-panel" }, h("h2", { class: "ct-panel__head" }, title), h("div", { class: "ct-panel__body" }, ...body));
}

/**
 * A status or choice label in the choice's color (data, from the schema).
 * @param {{ label: string, color?: string | undefined, onclick?: ((e: MouseEvent) => void) | undefined, title?: string | undefined, small?: boolean }} o
 */
export function chip(o) {
  const el = o.onclick
    ? h("button", { type: "button", class: `ct-chip${o.small ? " ct-chip--small" : ""}`, title: o.title ?? null, onclick: /** @type {EventListener} */ (o.onclick) }, h("span", { class: "ct-chip__text" }, o.label), icon("chevron-down", { class: "ct-chip__arrow", size: 12 }))
    : h("span", { class: `ct-chip ct-chip--static${o.small ? " ct-chip--small" : ""}`, title: o.title ?? null }, h("span", { class: "ct-chip__text" }, o.label));
  if (o.color) el.style.setProperty("--ct-chip-color", o.color);
  return el;
}
