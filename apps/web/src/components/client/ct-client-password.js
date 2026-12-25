// A client session that must set a new password first (ADR-0054) sees only this page, then where it was going.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { errorText, FormError } from "../../lib/form.js";
import { navigate } from "../../lib/router.js";
import { newPasswordInputs } from "../account-view.js";
import { clientChangePassword, currentClient } from "./client-session.js";
import { brand } from "./ct-client-sign-in.js";
import { setTitle } from "../../lib/client-branding.js";

export class CtClientPassword extends HTMLElement {
  connectedCallback() {
    setTitle(t("client.passwordTitle"));
    const currentPassword = h("input", { class: "ct-input", id: "ct-client-current", type: "password", autocomplete: "current-password", required: true, maxlength: 1000 });
    const inputs = newPasswordInputs(currentClient()?.login ?? null, "ct-client-change");
    const message = h("p", { class: "ct-client__error", role: "alert" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-client__submit", type: "submit" }, t("client.passwordSubmit"));
    const form = h(
      "form",
      { class: "ct-client__card ct-client__form", novalidate: true },
      h("h1", { class: "ct-client__title", tabindex: "-1" }, t("client.passwordTitle")),
      h("p", { class: "ct-client__subtitle" }, t("client.passwordSubtitle")),
      h("label", { class: "ct-label", for: currentPassword.id }, t("client.currentPassword")),
      currentPassword,
      ...inputs.elements,
      message,
      submit,
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentPassword.value) {
        message.textContent = t("error.required");
        currentPassword.focus();
        return;
      }
      let next;
      try {
        next = inputs.read();
      } catch (e) {
        message.textContent = e instanceof FormError ? e.message : errorText(e);
        return;
      }
      submit.disabled = true;
      submit.textContent = t("client.passwordSubmitting");
      try {
        await clientChangePassword(currentPassword.value, next);
        navigate(location.pathname + location.search, { replace: true });
      } catch (e) {
        message.textContent = errorText(e);
        submit.disabled = false;
        submit.textContent = t("client.passwordSubmit");
      }
    });
    render(this, h("div", { class: "ct-client__centered" }, brand(), form));
    currentPassword.focus();
  }
}
