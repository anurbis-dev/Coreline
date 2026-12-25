// The client site's branding (ADR-0101): the studio's name, logo and accent colour, read from the public endpoint before
// the first page is drawn and changed live by the client channel. Without branding the site looks as before
// ("Coreline · Client review"). Only the client site loads this module.

import { t } from "../i18n/index.js";
import { h } from "./dom.js";
import { contrastRatio } from "/shared/branding.ts";

/** @typedef {{ name: string | null, color: string | null, colorText: string | null, logo: string | null }} Branding */

/** @type {Branding} */
export const NO_BRANDING = Object.freeze({ name: null, color: null, colorText: null, logo: null });

/** Fired on `brandingEvents` after the branding changed. */
export const BRANDING_EVENT = "branding";
export const brandingEvents = new EventTarget();

/** @type {Branding} */
let current = NO_BRANDING;
const DEFAULT_ICON = "/favicon.svg";
const HEX = /^#[0-9a-f]{6}$/;
/** The client page's darkest surface (app.css `--ct-bg-secondary`): an accent too close to it gets outlined buttons. */
const PAGE_SURFACE = "#0d0f15";
const LOGO = /^\/api\/client\/branding\/logo\/logo-[0-9a-f]{32}\.(png|jpg|webp|svg)$/;

export const currentBranding = () => current;

/**
 * A branding body as the client site trusts it: the four known keys with well-formed values, anything else dropped.
 * A logo is only ever a same-origin path of the branding route, so a URL elsewhere is never loaded.
 * @param {unknown} body
 * @returns {Branding}
 */
export function cleanBranding(body) {
  const b = /** @type {Record<string, unknown>} */ (body && typeof body === "object" ? body : {});
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : null;
  const color = typeof b.color === "string" && HEX.test(b.color) ? b.color : null;
  const colorText = color && typeof b.colorText === "string" && HEX.test(b.colorText) ? b.colorText : null;
  const logo = typeof b.logo === "string" && LOGO.test(b.logo) ? b.logo : null;
  return { name, color: colorText ? color : null, colorText, logo };
}

/** The site's name in a tab title and beside "Client review": the studio's, or "Client review" when unset. */
export const siteName = () => current.name ?? t("client.siteName");

/**
 * The browser tab title: the page, then the studio (or "Client review").
 * @param {...string} parts
 */
export function setTitle(...parts) {
  document.title = [...parts.filter(Boolean), siteName()].join(" · ");
}

/**
 * Reads the branding before the first page is drawn. A failure keeps the default look (it is decoration, never worth
 * blocking the site); the client channel sends the branding again when it connects.
 */
export async function loadBranding() {
  try {
    const res = await fetch("/api/client/branding", { credentials: "same-origin", headers: { accept: "application/json" } });
    if (res.ok) applyBranding(await res.json());
  } catch {
    // Unreachable server: the shell shows its own error for the session read.
  }
}

/**
 * Applies a branding body: page colours, favicon, the tab title's last part and every brand mark on the page.
 * @param {unknown} body
 */
export function applyBranding(body) {
  const next = cleanBranding(body);
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  const before = siteName();
  const logoChanged = next.logo !== current.logo;
  current = next;
  const root = document.documentElement.style;
  if (next.color && next.colorText) {
    root.setProperty("--ct-accent", next.color);
    root.setProperty("--ct-accent-primary", next.color);
    root.setProperty("--ct-accent-text", next.colorText);
  } else for (const p of ["--ct-accent", "--ct-accent-primary", "--ct-accent-text"]) root.removeProperty(p);
  document.body?.classList.toggle("ct-client-body--branded", Boolean(next.color));
  // A near-black accent would leave a primary button the colour of the page: it gets an outline instead.
  document.body?.classList.toggle("ct-client-body--accent-faint", Boolean(next.color && contrastRatio(next.color, PAGE_SURFACE) < 1.5));
  const after = siteName();
  if (before !== after) {
    if (document.title === before) document.title = after;
    else if (document.title.endsWith(` · ${before}`)) document.title = `${document.title.slice(0, -before.length)}${after}`;
  }
  if (logoChanged) setFavicon(next.logo);
  for (const mark of document.querySelectorAll("[data-ct-brand]")) mark.replaceChildren(...brandParts());
  brandingEvents.dispatchEvent(new Event(BRANDING_EVENT));
}

/** The tab icon: the logo fitted into a square (drawn on a canvas), the logo itself if that fails, or Coreline's. */
function setFavicon(/** @type {string | null} */ logo) {
  let link = /** @type {HTMLLinkElement | null} */ (document.querySelector("link[rel='icon']"));
  if (!link) link = document.head.appendChild(Object.assign(document.createElement("link"), { rel: "icon" }));
  const set = (/** @type {string} */ href, /** @type {string} */ type) => {
    if (logo !== current.logo) return;
    link.href = href;
    link.type = type;
  };
  if (!logo) {
    link.href = DEFAULT_ICON;
    link.type = "image/svg+xml";
    return;
  }
  const img = new Image();
  img.onload = () => {
    try {
      const size = 64;
      const canvas = Object.assign(document.createElement("canvas"), { width: size, height: size });
      const ctx = canvas.getContext("2d");
      const w = img.naturalWidth || size;
      const ht = img.naturalHeight || size;
      if (!ctx) throw new Error("no canvas");
      const scale = Math.min(size / w, size / ht);
      ctx.drawImage(img, (size - w * scale) / 2, (size - ht * scale) / 2, w * scale, ht * scale);
      set(canvas.toDataURL("image/png"), "image/png");
    } catch {
      set(logo, "");
    }
  };
  img.onerror = () => set(DEFAULT_ICON, "image/svg+xml");
  img.src = logo;
}

/**
 * What a brand mark holds: the logo and the studio name with "Client review" beside it; without branding, "Coreline"
 * and "Client review" as before. A logo that fails to load leaves the name (or Coreline's) in its place.
 * @returns {Node[]}
 */
export function brandParts() {
  const b = current;
  const sub = h("span", { class: "ct-client__brand-sub" }, t("client.siteName"));
  // Without a logo the mark is as it always was: the name and "Client review" on one baseline.
  if (!b.logo) return [h("span", { class: "ct-client__brand-name" }, b.name ?? t("app.name")), sub];
  const text = h("span", { class: "ct-client__brand-text" }, b.name ? h("span", { class: "ct-client__brand-name" }, b.name) : null, sub);
  // With a name beside it the logo is decoration; alone, it names the studio.
  const img = h("img", { class: "ct-client__brand-logo", src: b.logo, alt: b.name ? "" : t("client.brandLogo"), decoding: "async" });
  img.addEventListener("error", () => {
    img.remove();
    if (!b.name) text.prepend(h("span", { class: "ct-client__brand-name" }, t("app.name")));
  });
  return [img, text];
}
