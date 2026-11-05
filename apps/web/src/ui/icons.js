// SVG icons by name. Elements are built through the DOM, so the Content Security Policy needs no exception.

import { ICON_SHAPES } from "./icon-shapes.js";

const SVG = "http://www.w3.org/2000/svg";

/**
 * @param {string} name a key of ICON_SHAPES
 * @param {{ class?: string, size?: number }} [options]
 * @returns {SVGSVGElement}
 */
export function icon(name, options = {}) {
  const svg = document.createElementNS(SVG, "svg");
  const size = String(options.size ?? 14);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", options.class ? `ct-icon ${options.class}` : "ct-icon");
  for (const [tag, attrs] of ICON_SHAPES[name] ?? []) {
    const shape = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v);
    svg.append(shape);
  }
  return svg;
}
