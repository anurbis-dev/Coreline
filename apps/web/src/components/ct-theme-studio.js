// The theme studio (ADR-0034): built-in and personal presets, and every color token with a picker. Changes apply at once
// and stay in this browser. Escape goes back to the page the person came from.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { goBack } from "../lib/router.js";
import { PRESETS, THEME_EVENT, TOKEN_GROUPS, loadTheme, saveTheme } from "../lib/theme.js";
import { colorSwatch } from "../ui/color-picker.js";
import { panel } from "../ui/controls.js";
import { icon } from "../ui/icons.js";

export class CtThemeStudio extends HTMLElement {
  state = loadTheme();
  onKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (/** @type {Element} */ (e.target).closest?.("input, textarea, select")) return;
    goBack("/");
  };

  /** A theme saved elsewhere on the page (the user menu's light/dark switch): show it, and edit that from now on. */
  onTheme = () => {
    if (this.saving) return;
    this.state = loadTheme();
    this.draw();
  };
  saving = false;

  connectedCallback() {
    document.title = `${t("nav.theme")} · ${t("app.name")}`;
    window.addEventListener("keydown", this.onKey);
    window.addEventListener(THEME_EVENT, this.onTheme);
    this.draw();
  }

  disconnectedCallback() {
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener(THEME_EVENT, this.onTheme);
  }

  commit() {
    this.saving = true;
    try {
      saveTheme(this.state);
    } finally {
      this.saving = false;
    }
  }

  draw() {
    const state = this.state;
    const presets = [
      ...Object.entries(PRESETS).map(([id, p]) => ({ id, name: t(p.label), colors: p.colors })),
      ...Object.entries(state.custom).map(([id, p]) => ({ id, name: p.name, colors: p.colors })),
    ];
    const name = h("input", { class: "ct-input ct-theme__name", type: "text", placeholder: t("theme.presetName"), "aria-label": t("theme.presetName") });
    render(
      this,
      h(
        "section",
        { class: "ct-theme__head" },
        h("div", {}, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("nav.theme")), h("p", { class: "ct-muted" }, t("theme.subtitle"))),
        h(
          "div",
          { class: "ct-theme__presets" },
          presets.map((p) =>
            h(
              "button",
              {
                type: "button",
                class: `ct-toggle-chip${state.active === p.id ? " ct-toggle-chip--on" : ""}`,
                "aria-pressed": String(state.active === p.id),
                onclick: () => {
                  state.active = p.id;
                  state.colors = { ...p.colors };
                  this.commit();
                  this.draw();
                },
              },
              p.name,
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "ct-theme__groups" },
        TOKEN_GROUPS.map((group) =>
          panel(
            t(group.label),
            group.tokens.map((token) => {
              const hex = h("span", { class: "ct-theme__hex ct-mono" }, state.colors[token.key] ?? "");
              return h(
                "div",
                { class: "ct-theme__token" },
                h("div", {}, h("div", { class: "ct-theme__token-name" }, t(token.label)), h("div", { class: "ct-theme__token-hint ct-muted" }, t(token.hint))),
                h(
                  "div",
                  { class: "ct-theme__token-value" },
                  hex,
                  colorSwatch({
                    value: state.colors[token.key] ?? "",
                    label: t(token.label),
                    onChange: (value) => {
                      state.colors[token.key] = value;
                      hex.textContent = value;
                      this.commit();
                    },
                  }),
                ),
              );
            }),
          ),
        ),
      ),
      h(
        "form",
        {
          class: "ct-theme__save",
          onsubmit: (e) => {
            e.preventDefault();
            const text = name.value.trim();
            if (!text) return;
            const id = `custom-${Date.now()}`;
            state.custom[id] = { name: text, colors: { ...state.colors } };
            state.active = id;
            this.commit();
            this.draw();
          },
        },
        name,
        h("button", { type: "submit", class: "ct-button ct-button--primary" }, icon("save"), t("theme.savePreset")),
      ),
    );
  }
}
