// A color swatch that opens a picker: a saturation and brightness area, a hue slider, the five colors used last, and a
// hex box. Recent colors are shared by every picker and remembered in this browser.

import { hexToHsv, hsvToHex, isHex } from "../lib/color.js";
import { h } from "../lib/dom.js";
import { t } from "../i18n/index.js";
import { openPopover } from "./popover.js";

const RECENT_KEY = "ct-recent-colors";

/** @returns {string[]} */
function loadRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "null");
    if (Array.isArray(list)) return list.filter(isHex).slice(0, 5);
  } catch {
    // Storage may be refused or damaged; the defaults below are fine.
  }
  return ["#38bdf8", "#0284c7", "#10b981", "#f59e0b", "#ef4444"];
}

/** @param {string} hex */
function rememberRecent(hex) {
  if (!isHex(hex)) return;
  const norm = hex.toLowerCase();
  const list = [norm, ...loadRecent().filter((c) => c !== norm)].slice(0, 5);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Without storage the recent list is just not kept.
  }
}

/**
 * @param {{ value: string, onChange: (hex: string) => void, label: string }} o
 * @returns {HTMLButtonElement}
 */
export function colorSwatch(o) {
  let value = o.value;
  const paint = () => (button.style.backgroundColor = isHex(value) ? value : "transparent");
  const button = h("button", {
    type: "button",
    class: "ct-swatch-button",
    title: o.label,
    "aria-label": o.label,
    "aria-haspopup": "dialog",
    onclick: () => {
      openPicker(button, value, (hex) => {
        value = hex;
        paint();
        o.onChange(hex);
      });
    },
  });
  paint();
  return button;
}

/**
 * @param {HTMLElement} anchor
 * @param {string} start
 * @param {(hex: string) => void} onChange
 */
function openPicker(anchor, start, onChange) {
  const hsv = hexToHsv(isHex(start) ? start : "#38bdf8");
  let current = start;
  const set = (/** @type {string} */ hex) => {
    current = hex;
    hexInput.value = hex;
    onChange(hex);
  };
  const fromHsv = () => set(hsvToHex(hsv.h, hsv.s, hsv.v));

  const dot = h("div", { class: "ct-picker__dot" });
  const zone = h("div", { class: "ct-picker__zone", "aria-hidden": "true" }, dot);
  const paintZone = () => {
    zone.style.backgroundColor = `hsl(${hsv.h}, 100%, 50%)`;
    dot.style.left = `${hsv.s * 100}%`;
    dot.style.top = `${(1 - hsv.v) * 100}%`;
  };
  const moveTo = (/** @type {PointerEvent} */ e) => {
    const r = zone.getBoundingClientRect();
    hsv.s = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    hsv.v = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
    paintZone();
    fromHsv();
  };
  zone.addEventListener("pointerdown", (e) => {
    zone.setPointerCapture(e.pointerId);
    moveTo(e);
    zone.addEventListener("pointermove", moveTo);
    zone.addEventListener("pointerup", () => zone.removeEventListener("pointermove", moveTo), { once: true });
  });

  const hue = h("input", {
    type: "range",
    class: "ct-picker__hue",
    min: 0,
    max: 360,
    value: Math.round(hsv.h),
    "aria-label": t("theme.hue"),
    oninput: () => {
      hsv.h = Number(hue.value);
      paintZone();
      fromHsv();
    },
  });

  const hexInput = h("input", {
    type: "text",
    class: "ct-input ct-picker__hex ct-mono",
    value: start,
    "aria-label": t("theme.hex"),
    spellcheck: "false",
    oninput: () => {
      if (!isHex(hexInput.value)) return;
      Object.assign(hsv, hexToHsv(hexInput.value));
      hue.value = String(Math.round(hsv.h));
      paintZone();
      current = hexInput.value;
      onChange(hexInput.value);
    },
  });

  const recent = h(
    "div",
    { class: "ct-picker__recent" },
    loadRecent().map((hex) => {
      const b = h("button", {
        type: "button",
        class: "ct-picker__recent-color",
        title: hex,
        "aria-label": hex,
        onclick: () => {
          Object.assign(hsv, hexToHsv(hex));
          hue.value = String(Math.round(hsv.h));
          paintZone();
          set(hex);
        },
      });
      b.style.backgroundColor = hex;
      return b;
    }),
  );
  paintZone();
  openPopover({
    anchor,
    align: "end",
    proximity: 40,
    className: "ct-picker",
    content: [zone, hue, h("div", { class: "ct-picker__label ct-mono" }, t("theme.recent")), recent, h("div", { class: "ct-picker__row" }, h("span", { class: "ct-picker__label ct-mono" }, t("theme.hex")), hexInput)],
    onClose: () => rememberRecent(current),
  });
}
