// The page a person opens on any device to sign a waiting program in (ADR-0117, RFC 8628): they type the code the
// program shows, see what is asking, and continue with their identity provider or refuse. The code is typed, never
// taken from a link, so a code someone else sent cannot sign a stranger's program in with one click.

import { t, locale } from "../i18n/index.js";
import { api, ApiError, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { appLabelKey } from "./ct-app-signed-in.js";

/** @typedef {{ client: string, clientName: string | null, createdAt: string, expiresAt: string }} DeviceRequest */

/** @param {unknown} e */
const deviceErrorKey = (e) => (e instanceof ApiError && e.code === "unknown_code" ? "device.unknownCode" : errorMessageKey(e));

export class CtDeviceSignIn extends HTMLElement {
  connectedCallback() {
    document.title = `${t("device.title")} · ${t("app.name")}`;
    const error = new URLSearchParams(location.search).get("error");
    this.enter(error === "unknown_code" ? t("device.unknownCode") : error === "too_many_attempts" ? t("error.tooManyAttempts") : "");
  }

  /**
   * Step one: the code.
   * @param {string} [problem]
   */
  enter(problem = "") {
    const input = h("input", {
      class: "ct-input ct-device__code",
      id: "ct-device-code",
      name: "code",
      autocomplete: "off",
      autocapitalize: "characters",
      spellcheck: "false",
      inputmode: "text",
      maxlength: 12,
      required: true,
    });
    const message = h("p", { class: "ct-sign-in__error", role: "alert", id: "ct-device-error" }, problem);
    const submit = h("button", { class: "ct-button ct-button--primary ct-sign-in__submit", type: "submit" }, t("device.continue"));
    const form = h(
      "form",
      { class: "ct-card ct-sign-in__form", novalidate: true, "aria-describedby": "ct-device-error" },
      h("h1", { class: "ct-sign-in__title" }, t("device.title")),
      h("p", { class: "ct-sign-in__subtitle" }, t("device.subtitle")),
      message,
      h("div", { class: "ct-sign-in__fields" }, h("label", { class: "ct-label", for: "ct-device-code" }, t("device.code")), input, submit),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const code = input.value.trim();
      if (!code) {
        message.textContent = t("error.required");
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }
      input.removeAttribute("aria-invalid");
      message.textContent = "";
      submit.disabled = true;
      submit.textContent = t("device.checking");
      try {
        const body = /** @type {{ request: DeviceRequest, providers: Array<{ key: string, name: string }> }} */ (await api("POST", "/auth/handoff/device/lookup", { userCode: code }));
        this.confirm(code, body.request, body.providers);
      } catch (e) {
        message.textContent = t(deviceErrorKey(e));
        input.setAttribute("aria-invalid", "true");
        submit.disabled = false;
        submit.textContent = t("device.continue");
        input.focus();
      }
    });
    render(this, h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), form));
    input.focus();
  }

  /**
   * Step two: what is asking, then a provider or a refusal.
   * @param {string} code
   * @param {DeviceRequest} request
   * @param {Array<{ key: string, name: string }>} providers
   */
  confirm(code, request, providers) {
    const app = t(appLabelKey(request.client));
    const when = new Date(request.createdAt).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
    const message = h("p", { class: "ct-sign-in__error", role: "alert" });
    const buttons = providers.map((p) =>
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--primary ct-sign-in__submit",
          onclick: (/** @type {Event} */ e) => {
            const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
            b.disabled = true;
            b.textContent = t("signIn.sso.redirecting", { name: p.name });
            // A full page load: the provider's page, then back through the server's callback.
            location.assign(`/api/auth/handoff/device/start?${new URLSearchParams({ user_code: code, provider: p.key })}`);
          },
        },
        t("signIn.sso.with", { name: p.name }),
      ),
    );
    const deny = h(
      "button",
      {
        type: "button",
        class: "ct-button ct-button--quiet ct-sign-in__alt",
        onclick: async () => {
          deny.disabled = true;
          try {
            await api("POST", "/auth/handoff/device/deny", { userCode: code });
            this.done(t("device.deniedTitle"), t("device.denied"));
          } catch (e) {
            message.textContent = t(deviceErrorKey(e));
            deny.disabled = false;
          }
        },
      },
      t("device.deny"),
    );
    const card = h(
      "div",
      { class: "ct-card ct-sign-in__form" },
      h("h1", { class: "ct-sign-in__title" }, t("device.confirmTitle")),
      h("p", {}, request.clientName ? t("device.requestFrom", { app, name: request.clientName, time: when }) : t("device.request", { app, time: when })),
      h("p", { class: "ct-muted ct-sign-in__note" }, t("device.warning")),
      message,
      h("div", { class: "ct-sign-in__providers" }, ...buttons, providers.length ? null : h("p", {}, t("device.noProvider")), deny),
    );
    render(this, h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), card));
    /** @type {HTMLButtonElement | undefined} */ (buttons[0])?.focus();
  }

  /**
   * @param {string} title
   * @param {string} text
   */
  done(title, text) {
    render(
      this,
      h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), h("div", { class: "ct-card ct-sign-in__form", role: "status" }, h("h1", { class: "ct-sign-in__title" }, title), h("p", {}, text))),
    );
  }
}
