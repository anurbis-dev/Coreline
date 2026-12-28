// Floating panels and menus (ADR-0034). They live in the browser's top layer (the `popover` attribute), so they are
// drawn above everything, dialogs included. A tap outside or Escape closes them; a menu also closes when the mouse
// leaves it and its submenus by more than a small distance, after it has been inside once. Opening moves the focus
// into the panel; closing gives it back to where it was, so the keyboard never loses its place.

import { h, render } from "../lib/dom.js";
import { icon } from "./icons.js";

/**
 * @typedef {{ el: HTMLElement, close: () => void, closed: boolean }} PopoverHandle
 * @typedef {{ el: HTMLElement, close: () => void, closed: boolean, parent: Entry | null, proximity: number,
 *   entered: boolean, onClose: (() => void) | undefined }} Entry
 * @typedef {{ label?: string, icon?: string, hint?: string, checked?: boolean, active?: boolean, danger?: boolean, disabled?: boolean,
 *   keepOpen?: boolean, onSelect?: () => void, submenu?: () => (MenuItem[] | HTMLElement), heading?: string, separator?: boolean,
 *   swatch?: string, element?: HTMLElement }} MenuItem
 */

/** @type {Entry[]} */
const stack = [];
/** What the press that closed a panel landed on: if that is the panel's button, its click must not open the panel again. */
let closingPress = /** @type {Node | null} */ (null);
let closedAt = 0;

/** @param {number} x @param {number} y @param {DOMRect} r */
const distance = (x, y, r) => Math.hypot(Math.max(0, r.left - x, x - r.right), Math.max(0, r.top - y, y - r.bottom));

/** @param {PointerEvent} e */
function onPointerDown(e) {
  const target = /** @type {Node} */ (e.target);
  const inside = stack.findLastIndex((p) => p.el.contains(target));
  for (let i = stack.length - 1; i > inside; i--) {
    closingPress = target;
    closedAt = performance.now();
    /** @type {Entry} */ (stack[i]).close();
  }
}

/** @param {KeyboardEvent} e */
function onKeyDown(e) {
  if (e.key !== "Escape" || !stack.length) return;
  e.stopPropagation();
  e.preventDefault();
  stack.at(-1)?.close();
}

/** @param {MouseEvent} e */
function onMouseMove(e) {
  for (const root of stack.filter((p) => p.proximity > 0 && !p.parent)) {
    const family = stack.filter((p) => isInFamily(p, root));
    const nearest = Math.min(...family.map((p) => distance(e.clientX, e.clientY, p.el.getBoundingClientRect())));
    if (nearest === 0) root.entered = true;
    else if (root.entered && nearest > root.proximity) root.close();
  }
}

/** @param {Entry} p @param {Entry} root */
function isInFamily(p, root) {
  /** @type {Entry | null} */
  let at = p;
  while (at) {
    if (at === root) return true;
    at = at.parent;
  }
  return false;
}

/** @param {boolean} on */
function listen(on) {
  const method = on ? "addEventListener" : "removeEventListener";
  window[method]("pointerdown", /** @type {EventListener} */ (onPointerDown), true);
  window[method]("keydown", /** @type {EventListener} */ (onKeyDown), true);
  window[method]("mousemove", /** @type {EventListener} */ (onMouseMove));
  window[method]("resize", closeAllPopovers);
}

const FOCUSABLE = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/**
 * Where the focus goes back to when a panel closes: the anchor when it can take focus, else what had it.
 * @param {Element | undefined} anchor
 * @returns {HTMLElement | null}
 */
function focusReturn(anchor) {
  if (anchor instanceof HTMLElement && anchor.matches(FOCUSABLE)) return anchor;
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

/** Closes every open panel, for example on navigation. */
export function closeAllPopovers() {
  for (const p of [...stack].reverse()) p.close();
}

/**
 * Shows a floating panel next to an element or at a point.
 * @param {{ anchor?: Element, point?: { x: number, y: number }, content: Node | Node[], className?: string,
 *   side?: "bottom" | "right", align?: "start" | "end", proximity?: number, parent?: PopoverHandle, onClose?: () => void,
 *   focus?: boolean }} options `focus: false` leaves the focus where it is (search results under a box being typed in,
 *   a submenu opened by hovering)
 * @returns {PopoverHandle | null} null when the tap that closed this panel just now is the one opening it
 */
export function openPopover(options) {
  const { anchor, point, content, className, side = "bottom", align = "start", proximity = 0, parent, onClose, focus = true } = options;
  if (anchor && closingPress && anchor.contains(closingPress) && performance.now() - closedAt < 400) {
    closingPress = null;
    return null;
  }
  const el = h("div", { class: className ? `ct-pop ${className}` : "ct-pop", popover: "manual" });
  el.append(...(Array.isArray(content) ? content : [content]));
  // Everything outside a modal dialog is inert, so inside one the panel belongs to the dialog.
  (anchor?.closest("dialog[open]") ?? document.querySelector("dialog[open]") ?? document.body).append(el);
  const returnTo = focusReturn(anchor);
  el.showPopover();
  place(el, { anchor, point, side, align });
  /** @type {Entry} */
  const entry = {
    el,
    closed: false,
    parent: /** @type {Entry | null} */ (parent ?? null),
    proximity,
    entered: false,
    onClose,
    close() {
      if (entry.closed) return;
      entry.closed = true;
      // Submenus go first.
      for (const p of [...stack].reverse()) if (p.parent === entry) p.close();
      const hadFocus = el.contains(document.activeElement);
      stack.splice(stack.indexOf(entry), 1);
      el.remove();
      if (!stack.length) listen(false);
      onClose?.();
      if (!returnTo) return;
      if (hadFocus) returnTo.focus({ preventScroll: true });
      // A tap outside lands after this: give the focus back only when it did not go to something else.
      setTimeout(() => {
        const active = document.activeElement;
        if (returnTo.isConnected && (!active || active === document.body)) returnTo.focus({ preventScroll: true });
      });
    },
  };
  if (!stack.length) listen(true);
  stack.push(entry);
  if (focus && !el.contains(document.activeElement)) /** @type {HTMLElement | null} */ (el.querySelector(FOCUSABLE))?.focus({ preventScroll: true });
  return entry;
}

/**
 * Places an open panel again next to its anchor, after its content changed size (a list that arrived).
 * @param {PopoverHandle} handle
 * @param {Element} anchor
 * @param {{ side?: "bottom" | "right", align?: "start" | "end" }} [o]
 */
export function placeAgain(handle, anchor, o = {}) {
  if (!handle.closed) place(handle.el, { anchor, point: undefined, side: o.side ?? "bottom", align: o.align ?? "start" });
}

/**
 * Keeps a panel inside the window; it opens on the other side when there is no room.
 * @param {HTMLElement} el
 * @param {{ anchor?: Element | undefined, point?: { x: number, y: number } | undefined, side: "bottom" | "right", align: "start" | "end" }} at
 */
function place(el, { anchor, point, side, align }) {
  const margin = 8;
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  let left = point?.x ?? 0;
  let top = point?.y ?? 0;
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    if (side === "right") {
      left = r.right + 4;
      if (left + w > vw - margin) left = r.left - w - 4;
      top = r.top;
    } else {
      left = align === "end" ? r.right - w : r.left;
      top = r.bottom + 4;
      if (top + hgt > vh - margin && r.top - hgt - 4 > margin) top = r.top - hgt - 4;
    }
  }
  el.style.left = `${Math.max(margin, Math.min(vw - w - margin, left))}px`;
  el.style.top = `${Math.max(margin, Math.min(vh - hgt - margin, top))}px`;
}

/**
 * Draws menu items.
 * @param {MenuItem[]} items
 * @param {() => PopoverHandle | null} owner the panel holding the menu
 * @returns {HTMLElement}
 */
export function menuList(items, owner) {
  /** @type {PopoverHandle | null} */
  let sub = null;
  const closeSub = () => {
    sub?.close();
    sub = null;
  };
  const list = h("div", { class: "ct-menu", role: "menu" });
  render(
    list,
    items.map((item) => {
      if (item.separator) return h("div", { class: "ct-menu__separator", role: "separator" });
      if (item.heading !== undefined) return h("div", { class: "ct-menu__heading" }, item.heading);
      if (item.element) return item.element;
      const openSub = (/** @type {HTMLElement} */ row, /** @type {boolean} */ focus) => {
        closeSub();
        const made = /** @type {() => MenuItem[] | HTMLElement} */ (item.submenu)();
        /** @type {PopoverHandle | null} */
        let handle = null;
        const content = Array.isArray(made) ? menuList(made, () => handle) : made;
        const parent = owner();
        const options = { anchor: row, side: /** @type {const} */ ("right"), content, ...(parent ? { parent } : {}), className: "ct-pop--menu", focus };
        // Pressing the row closes the submenu that hovering opened, and openPopover then refuses to reopen it (a
        // button's toggle). A row with a submenu always opens it: the refusal clears that state, so ask once more.
        handle = openPopover(options) ?? openPopover(options);
        sub = handle;
      };
      const row = h(
        "button",
        {
          type: "button",
          class: `ct-menu__item${item.danger ? " ct-menu__item--danger" : ""}${item.active ? " ct-menu__item--active" : ""}`,
          role: item.checked === undefined ? "menuitem" : "menuitemcheckbox",
          "aria-checked": item.checked === undefined ? null : String(item.checked),
          "aria-haspopup": item.submenu ? "menu" : null,
          disabled: item.disabled,
          onmouseenter: () => {
            if (item.submenu) openSub(row, false);
            else closeSub();
          },
          onclick: () => {
            if (item.submenu) {
              openSub(row, true);
              return;
            }
            if (item.checked !== undefined && item.keepOpen) {
              item.checked = !item.checked;
              const box = row.querySelector(".ct-menu__check");
              box?.replaceWith(icon(item.checked ? "checked" : "unchecked", { class: `ct-menu__check${item.checked ? " ct-menu__check--on" : ""}` }));
            } else if (!item.keepOpen) {
              closeChain(owner());
            }
            item.onSelect?.();
          },
        },
        item.checked !== undefined ? icon(item.checked ? "checked" : "unchecked", { class: `ct-menu__check${item.checked ? " ct-menu__check--on" : ""}` }) : item.icon ? icon(item.icon) : null,
        item.swatch ? swatchDot(item.swatch) : null,
        h("span", { class: "ct-menu__label" }, item.label ?? ""),
        item.hint ? h("span", { class: "ct-menu__hint" }, item.hint) : null,
        item.submenu ? icon("chevron-right", { class: "ct-menu__arrow" }) : null,
      );
      return row;
    }),
  );
  return list;
}

/**
 * Closes a panel and the panels it opened from.
 * @param {PopoverHandle | null} handle
 */
function closeChain(handle) {
  let at = /** @type {Entry | null} */ (handle);
  while (at?.parent) at = at.parent;
  at?.close();
}

/** @param {string} color */
function swatchDot(color) {
  const dot = h("span", { class: "ct-chip__dot", "aria-hidden": "true" });
  dot.style.background = color;
  return dot;
}

/**
 * Opens a menu next to an element or at a point. It closes when the mouse moves away.
 * @param {{ anchor?: Element, point?: { x: number, y: number }, items: MenuItem[], align?: "start" | "end", onClose?: () => void }} options
 * @returns {PopoverHandle | null}
 */
export function openMenu({ anchor, point, items, align, onClose }) {
  /** @type {PopoverHandle | null} */
  let handle = null;
  const list = menuList(items, () => handle);
  handle = openPopover({
    ...(anchor ? { anchor } : {}),
    ...(point ? { point } : {}),
    ...(align ? { align } : {}),
    ...(onClose ? { onClose } : {}),
    content: list,
    proximity: 40,
    className: "ct-pop--menu",
  });
  return handle;
}
