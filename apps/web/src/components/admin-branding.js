// Admin panel, clients section: the client site's branding (ADR-0101). The studio name, the accent colour and the logo
// that clients see on the sign-in and invite pages and on every page of the client site, with a preview of the client
// header. Administrators only, as the server's routes are. Changes made elsewhere (another administrator, the CLI)
// show the next time the section is opened.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText } from "../lib/form.js";
import { logoFileProblem, MAX_LOGO_BYTES, LOGO_ACCEPT } from "../lib/branding-form.js";
import { showMessage } from "../ui/toast.js";
import { button } from "./admin-schema.js";
import { normalizeColor, textColorOn, MAX_BRAND_NAME } from "/shared/branding.ts";

/**
 * @typedef {{ name: string | null, color: string | null, colorText: string | null, logo: string | null }} Branding
 * @typedef {{ branding: Branding, logo: { mime: string, size: number } | null }} AdminBranding
 */

/** @returns {Promise<AdminBranding>} */
const loadBranding = () => api("GET", "/admin/branding");

/**
 * Draws the branding block into `el`: loading, then the form; a failed read says why with Retry.
 * @param {HTMLElement} el
 */
export function drawBranding(el) {
  const draw = () =>
    loadBranding().then(
      (data) => el.isConnected && renderForm(el, data),
      (e) => el.isConnected && render(el, title(), h("p", { class: "ct-form__error", role: "alert" }, errorText(e), " ", button(t("budget.retry"), () => drawBranding(el)))),
    );
  render(el, title(), h("p", { class: "ct-muted", role: "status" }, t("app.loading")));
  void draw();
}

const title = () => h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("branding.title")));

/**
 * @param {HTMLElement} el
 * @param {AdminBranding} data
 */
function renderForm(el, data) {
  const b = data.branding;
  const name = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input", id: "ct-branding-name", maxlength: MAX_BRAND_NAME, placeholder: t("app.name"), value: b.name ?? "", autocomplete: "organization" }));
  const colorText = /** @type {HTMLInputElement} */ (
    h("input", { class: "ct-input ct-branding__hex", id: "ct-branding-color", maxlength: 7, placeholder: "#RRGGBB", value: b.color ?? "", spellcheck: "false", autocapitalize: "none", "aria-describedby": "ct-branding-color-hint" })
  );
  const picker = /** @type {HTMLInputElement} */ (h("input", { type: "color", class: "ct-branding__picker", value: b.color ?? "#0284c7", "aria-label": t("branding.pickColor") }));
  const message = h("p", { class: "ct-form__error", role: "alert", id: "ct-branding-error" });
  const preview = h("div", { class: "ct-branding__preview", "aria-label": t("branding.preview"), role: "img" });
  const save = /** @type {HTMLButtonElement} */ (button(t("branding.save"), () => void submit(), "ct-button--primary"));

  /** What the form says now, as the client header would draw it. */
  const drawPreview = () => {
    const color = normalizeColor(colorText.value);
    const shownName = name.value.trim() || (b.logo ? "" : t("app.name"));
    render(
      preview,
      h(
        "div",
        { class: "ct-branding__bar", style: color ? `box-shadow: inset 0 -2px 0 ${color}` : "" },
        b.logo ? h("img", { class: "ct-branding__logo", src: b.logo, alt: "" }) : null,
        shownName ? h("strong", { class: "ct-branding__name" }, shownName) : null,
        h("span", { class: "ct-muted" }, t("client.siteName")),
      ),
      h("span", { class: "ct-branding__sample", style: color ? `background: ${color}; color: ${textColorOn(color)}; border-color: ${color}` : "" }, t("client.signInSubmit")),
    );
  };
  colorText.addEventListener("input", () => {
    const color = normalizeColor(colorText.value);
    colorText.toggleAttribute("aria-invalid", colorText.value.trim() !== "" && !color);
    if (color) picker.value = color;
    drawPreview();
  });
  picker.addEventListener("input", () => {
    colorText.value = picker.value;
    colorText.removeAttribute("aria-invalid");
    drawPreview();
  });
  name.addEventListener("input", drawPreview);

  async function submit() {
    const raw = colorText.value.trim();
    const color = raw ? normalizeColor(raw) : null;
    if (raw && !color) {
      message.textContent = t("branding.badColor");
      colorText.focus();
      return;
    }
    message.textContent = "";
    save.disabled = true;
    save.textContent = t("branding.saving");
    try {
      const next = await api("PUT", "/admin/branding", { name: name.value.trim() || null, color });
      showMessage(t("branding.saved"));
      renderForm(el, next);
    } catch (e) {
      message.textContent = errorText(e);
      save.disabled = false;
      save.textContent = t("branding.save");
    }
  }

  // The logo: chosen, checked here for type and size (the server checks again, and reads the type from the bytes).
  const file = /** @type {HTMLInputElement} */ (h("input", { type: "file", accept: LOGO_ACCEPT, hidden: true }));
  const upload = /** @type {HTMLButtonElement} */ (button(b.logo ? t("branding.replaceLogo") : t("branding.uploadLogo"), () => file.click()));
  const logoMessage = h("p", { class: "ct-form__error", role: "alert" });
  file.addEventListener("change", async () => {
    const chosen = file.files?.[0];
    file.value = "";
    if (!chosen) return;
    const problem = logoFileProblem(chosen);
    if (problem) {
      logoMessage.textContent = t(problem, { kib: MAX_LOGO_BYTES / 1024 });
      return;
    }
    logoMessage.textContent = "";
    upload.disabled = true;
    upload.textContent = t("branding.uploading");
    try {
      const next = await api("PUT", "/admin/branding/logo", chosen);
      showMessage(t("branding.logoSaved"));
      renderForm(el, next);
    } catch (e) {
      logoMessage.textContent = errorText(e);
      upload.disabled = false;
      upload.textContent = b.logo ? t("branding.replaceLogo") : t("branding.uploadLogo");
    }
  });
  /** @type {HTMLButtonElement | null} */
  const removeLogo = b.logo
    ? /** @type {HTMLButtonElement} */ (
        button(t("branding.removeLogo"), () => {
          if (!removeLogo) return;
          removeLogo.disabled = true;
          removeLogo.textContent = t("branding.removing");
          api("DELETE", "/admin/branding/logo").then(
            (next) => {
              showMessage(t("branding.logoRemoved"));
              renderForm(el, next);
            },
            (e) => {
              logoMessage.textContent = errorText(e);
              removeLogo.disabled = false;
              removeLogo.textContent = t("branding.removeLogo");
            },
          );
        })
      )
    : null;
  const empty = !b.name && !b.color && !b.logo;
  const reset = empty
    ? null
    : button(t("branding.reset"), () =>
        void confirmAction(t("branding.resetTitle"), t("branding.resetText"), t("branding.reset"), async () => {
          const next = await api("DELETE", "/admin/branding");
          showMessage(t("branding.resetDone"));
          renderForm(el, next);
        }),
      );

  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, t("branding.title")), reset ? h("div", { class: "ct-admin__actions" }, reset) : null),
    h("p", { class: "ct-muted" }, t("branding.intro")),
    preview,
    h(
      "div",
      { class: "ct-branding__form" },
      h("label", { class: "ct-label", for: name.id }, t("branding.name")),
      name,
      h("label", { class: "ct-label", for: colorText.id }, t("branding.color")),
      h("div", { class: "ct-branding__color" }, picker, colorText),
      h("p", { class: "ct-muted ct-branding__hint", id: "ct-branding-color-hint" }, t("branding.colorHint")),
      message,
      h("div", { class: "ct-admin__actions" }, save),
      h("span", { class: "ct-label" }, t("branding.logo")),
      h(
        "div",
        { class: "ct-branding__logo-row" },
        b.logo ? h("img", { class: "ct-branding__logo-big", src: b.logo, alt: t("client.brandLogo") }) : h("span", { class: "ct-muted" }, t("branding.noLogo")),
        h("div", { class: "ct-admin__actions" }, upload, removeLogo, file),
      ),
      h("p", { class: "ct-muted ct-branding__hint" }, t("branding.logoHint", { kib: MAX_LOGO_BYTES / 1024 })),
      logoMessage,
    ),
  );
  drawPreview();
}
