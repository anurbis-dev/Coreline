// Color tokens and themes (ADR-0034). A theme is a set of colors written to CSS custom properties on <html>; every
// component draws with the properties, so a theme change needs no redraw. Per person, in this browser.

import { isHex, luminance } from "./color.js";
import { readPersonal, writePersonal } from "./personal-storage.js";

/** Token groups as the theme studio shows them. @type {{ label: string, tokens: { key: string, label: string, hint: string }[] }[]} */
export const TOKEN_GROUPS = [
  {
    label: "theme.groupSurfaces",
    tokens: [
      { key: "bgPrimary", label: "theme.bgPrimary", hint: "theme.bgPrimaryHint" },
      { key: "bgSecondary", label: "theme.bgSecondary", hint: "theme.bgSecondaryHint" },
      { key: "bgElevated", label: "theme.bgElevated", hint: "theme.bgElevatedHint" },
      { key: "bgHeader", label: "theme.bgHeader", hint: "theme.bgHeaderHint" },
    ],
  },
  {
    label: "theme.groupMenus",
    tokens: [
      { key: "menuBg", label: "theme.menuBg", hint: "theme.menuBgHint" },
      { key: "menuBorder", label: "theme.menuBorder", hint: "theme.menuBorderHint" },
      { key: "menuText", label: "theme.menuText", hint: "theme.menuTextHint" },
      { key: "menuHoverBg", label: "theme.menuHoverBg", hint: "theme.menuHoverBgHint" },
      { key: "menuHoverText", label: "theme.menuHoverText", hint: "theme.menuHoverTextHint" },
    ],
  },
  {
    label: "theme.groupGrid",
    tokens: [
      { key: "pinnedHeaderBg", label: "theme.pinnedHeaderBg", hint: "theme.pinnedHeaderBgHint" },
      { key: "pinnedHeaderText", label: "theme.pinnedHeaderText", hint: "theme.pinnedHeaderTextHint" },
      { key: "borderPrimary", label: "theme.borderPrimary", hint: "theme.borderPrimaryHint" },
      { key: "borderSecondary", label: "theme.borderSecondary", hint: "theme.borderSecondaryHint" },
    ],
  },
  {
    label: "theme.groupText",
    tokens: [
      { key: "textPrimary", label: "theme.textPrimary", hint: "theme.textPrimaryHint" },
      { key: "textSecondary", label: "theme.textSecondary", hint: "theme.textSecondaryHint" },
      { key: "textMuted", label: "theme.textMuted", hint: "theme.textMutedHint" },
      { key: "hoverBg", label: "theme.hoverBg", hint: "theme.hoverBgHint" },
      { key: "hoverText", label: "theme.hoverText", hint: "theme.hoverTextHint" },
      { key: "accentPrimary", label: "theme.accentPrimary", hint: "theme.accentPrimaryHint" },
      { key: "accentHighlight", label: "theme.accentHighlight", hint: "theme.accentHighlightHint" },
      { key: "rowHover", label: "theme.rowHover", hint: "theme.rowHoverHint" },
      { key: "rowSelected", label: "theme.rowSelected", hint: "theme.rowSelectedHint" },
    ],
  },
];

/** @typedef {Record<string, string>} ThemeColors */

/** Built-in themes; `dark` is also the default in the stylesheet, so nothing flashes on load. @type {Record<string, { label: string, colors: ThemeColors }>} */
export const PRESETS = {
  dark: {
    label: "theme.presetDark",
    colors: { bgPrimary: "#090a0f", bgSecondary: "#0d0f15", bgElevated: "#12151f", bgHeader: "#0b0d12", menuBg: "#131620", menuBorder: "#2a3245", menuText: "#d4d4d8", menuHoverBg: "#1a1f2c", menuHoverText: "#ffffff", pinnedHeaderBg: "#141926", pinnedHeaderText: "#38bdf8", borderPrimary: "#1a1e29", borderSecondary: "#262c3d", textPrimary: "#e4e4e7", textSecondary: "#a1a1aa", textMuted: "#71717a", hoverBg: "#181c28", hoverText: "#ffffff", accentPrimary: "#0284c7", accentHighlight: "#38bdf8", rowHover: "#12151e", rowSelected: "#0c2338" },
  },
  light: {
    label: "theme.presetLight",
    colors: { bgPrimary: "#f4f5f7", bgSecondary: "#ffffff", bgElevated: "#f8fafc", bgHeader: "#e2e8f0", menuBg: "#ffffff", menuBorder: "#cbd5e1", menuText: "#1e293b", menuHoverBg: "#e2e8f0", menuHoverText: "#0f172a", pinnedHeaderBg: "#e2e8f0", pinnedHeaderText: "#0369a1", borderPrimary: "#cbd5e1", borderSecondary: "#94a3b8", textPrimary: "#0f172a", textSecondary: "#334155", textMuted: "#64748b", hoverBg: "#e2e8f0", hoverText: "#0f172a", accentPrimary: "#0284c7", accentHighlight: "#0369a1", rowHover: "#f1f5f9", rowSelected: "#e0f2fe" },
  },
  obsidian: {
    label: "theme.presetObsidian",
    colors: { bgPrimary: "#040507", bgSecondary: "#080a0f", bgElevated: "#0e121a", bgHeader: "#050609", menuBg: "#0b0e14", menuBorder: "#2c374f", menuText: "#e2e8f0", menuHoverBg: "#161e2e", menuHoverText: "#7dd3fc", pinnedHeaderBg: "#0f1726", pinnedHeaderText: "#7dd3fc", borderPrimary: "#19202e", borderSecondary: "#2c374f", textPrimary: "#f8fafc", textSecondary: "#94a3b8", textMuted: "#64748b", hoverBg: "#131b2b", hoverText: "#ffffff", accentPrimary: "#0ea5e9", accentHighlight: "#7dd3fc", rowHover: "#0d131f", rowSelected: "#082f49" },
  },
};

const STORAGE_KEY = "coreline-theme";

/**
 * @typedef {{ active: string, colors: ThemeColors, custom: Record<string, { name: string, colors: ThemeColors }>,
 *   other?: { active: string, colors: ThemeColors } }} ThemeState `other`: the theme of the other scheme the person
 *   last used, so the light/dark switch gives their own colors back
 */

/** Sent on window when this page saved a theme, so a screen that keeps a copy (the theme studio) reloads it. */
export const THEME_EVENT = "coreline-theme";

/**
 * A token's custom property: bgPrimary → --ct-bg-primary.
 * @param {string} key
 */
export function tokenVar(key) {
  return `--ct-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

/**
 * Whether native controls should draw light or dark on these colors.
 * @param {ThemeColors} colors
 * @returns {"light" | "dark"}
 */
export function schemeOf(colors) {
  return isHex(colors.bgPrimary) && luminance(/** @type {string} */ (colors.bgPrimary)) > 0.4 ? "light" : "dark";
}

/**
 * Completes stored colors from the dark preset and drops anything that is not a color, so a damaged or older
 * value cannot break the page.
 * @param {unknown} colors
 * @returns {ThemeColors}
 */
export function cleanColors(colors) {
  const base = /** @type {{ colors: ThemeColors }} */ (PRESETS.dark).colors;
  /** @type {ThemeColors} */
  const out = { ...base };
  if (colors && typeof colors === "object") {
    for (const key of Object.keys(base)) {
      const value = /** @type {Record<string, unknown>} */ (colors)[key];
      if (isHex(value)) out[key] = /** @type {string} */ (value);
    }
  }
  return out;
}

/**
 * Reads the stored state.
 * @param {string | null} text the stored JSON
 * @returns {ThemeState}
 */
export function parseState(text) {
  try {
    const raw = JSON.parse(text ?? "null");
    if (raw && typeof raw === "object") {
      /** @type {ThemeState["custom"]} */
      const custom = {};
      for (const [id, p] of Object.entries(raw.custom ?? {})) {
        const preset = /** @type {{ name?: unknown, colors?: unknown }} */ (p);
        if (typeof preset?.name === "string") custom[id] = { name: preset.name, colors: cleanColors(preset.colors) };
      }
      /** @type {ThemeState} */
      const state = { active: typeof raw.active === "string" ? raw.active : "dark", colors: cleanColors(raw.colors), custom };
      if (raw.other && typeof raw.other === "object" && typeof raw.other.active === "string") state.other = { active: raw.other.active, colors: cleanColors(raw.other.colors) };
      return state;
    }
  } catch {
    // A damaged value falls back to the default theme.
  }
  return { active: "dark", colors: cleanColors(null), custom: {} };
}

/** @returns {ThemeState} */
export function loadTheme() {
  try {
    return parseState(readPersonal(STORAGE_KEY));
  } catch {
    return parseState(null);
  }
}

/**
 * Stores the state and applies its colors.
 * @param {ThemeState} state
 */
export function saveTheme(state) {
  writePersonal(STORAGE_KEY, JSON.stringify(state));
  applyColors(state.colors);
  globalThis.dispatchEvent?.(new Event(THEME_EVENT));
}

/**
 * The state after the one-step light/dark switch. The colors in use are kept as `other`, so switching back restores
 * them, edits and personal presets included; without a kept theme of the other scheme, the built-in one is used.
 * @param {ThemeState} state
 * @returns {ThemeState}
 */
export function switchScheme(state) {
  const target = schemeOf(state.colors) === "dark" ? "light" : "dark";
  const kept = state.other && schemeOf(state.other.colors) === target ? state.other : null;
  const preset = /** @type {{ colors: ThemeColors }} */ (PRESETS[target]);
  return {
    ...state,
    active: kept ? kept.active : target,
    colors: { ...(kept ? kept.colors : preset.colors) },
    other: { active: state.active, colors: { ...state.colors } },
  };
}

/**
 * Writes colors to the page.
 * @param {ThemeColors} colors
 */
export function applyColors(colors) {
  const root = document.documentElement;
  for (const [key, value] of Object.entries(colors)) root.style.setProperty(tokenVar(key), value);
  const scheme = schemeOf(colors);
  root.dataset.scheme = scheme;
  root.style.colorScheme = scheme;
}
