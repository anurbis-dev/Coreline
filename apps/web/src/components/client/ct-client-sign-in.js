// The client site's sign-in (ADR-0098): the same session API as the studio (POST /api/auth/login), on a page of its
// own. A studio account that signs in here goes to the studio app.

import { t } from "../../i18n/index.js";
import { ApiError, errorMessageKey } from "../../lib/api.js";
import { isClientAccount, safeClientNext } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { navigate } from "../../lib/router.js";
import { clientSignIn } from "./client-session.js";

export class CtClientSignIn extends HTMLElement {
  connectedCallback() {
    document.title = `${t("client.signInTitle")} · ${t("client.siteName")}`;
    const login = h("input", { class: "ct-input", id: "ct-client-login", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true, maxlength: 64 });
    const password = h("input", { class: "ct-input", id: "ct-client-password", name: "password", type: "password", autocomplete: "current-password", required: true, maxlength: 1000 });
    const message = h("p", { class: "ct-client__error", role: "alert", id: "ct-client-sign-in-error" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-client__submit", type: "submit" }, t("client.signInSubmit"));
    const form = h(
      "form",
      { class: "ct-client__card ct-client__form", novalidate: true, "aria-describedby": "ct-client-sign-in-error" },
      h("h1", { class: "ct-client__title", tabindex: "-1" }, t("client.signInTitle")),
      h("p", { class: "ct-client__subtitle" }, t("client.signInSubtitle")),
      h("label", { class: "ct-label", for: login.id }, t("client.login")),
      login,
      h("label", { class: "ct-label", for: password.id }, t("client.password")),
      password,
      message,
      submit,
      h("p", { class: "ct-client__hint" }, t("client.signInHelp")),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const empty = [login, password].find((i) => i.value.trim() === "");
      if (empty) {
        message.textContent = t("error.required");
        empty.setAttribute("aria-invalid", "true");
        empty.focus();
        return;
      }
      for (const i of [login, password]) i.removeAttribute("aria-invalid");
      message.textContent = "";
      submit.disabled = true;
      submit.textContent = t("client.signingIn");
      try {
        const user = await clientSignIn(login.value.trim(), password.value);
        // A studio account signed in on the client page: the studio app is its home.
        if (!isClientAccount(user)) {
          location.replace("/");
          return;
        }
        navigate(safeClientNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        const wrong = e instanceof ApiError && e.code === "unauthorized";
        message.textContent = t(wrong ? "error.wrongCredentials" : errorMessageKey(e));
        if (wrong) {
          password.value = "";
          password.setAttribute("aria-invalid", "true");
          password.focus();
        }
        submit.disabled = false;
        submit.textContent = t("client.signInSubmit");
      }
    });
    render(this, h("div", { class: "ct-client__centered" }, brand(), form));
    login.focus();
  }
}

/** The site's name above a bare page's card. */
export function brand() {
  return h("p", { class: "ct-client__brand ct-client__brand--bare" }, h("span", { class: "ct-client__brand-name" }, t("app.name")), h("span", { class: "ct-client__brand-sub" }, t("client.siteName")));
}
