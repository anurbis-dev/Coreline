// "Set a new password" (ADR-0054): the only page a session sees while its account must change the password. After
// the change the same session goes on to where the person was going (`?next=`).

import { t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError } from "../lib/form.js";
import { navigate, safeNext } from "../lib/router.js";
import { changePassword, currentUser, signOut } from "../lib/session.js";
import { newPasswordInputs } from "./account-view.js";

export class CtPassword extends HTMLElement {
  connectedCallback() {
    document.title = `${t("account.setNewPassword")} · ${t("app.name")}`;
    const user = currentUser();
    if (!user) return;
    const current = h("input", { class: "ct-input", id: "ct-password-current", type: "password", autocomplete: "current-password", maxlength: 1000, required: true });
    const fresh = newPasswordInputs(user.login, "ct-password");
    const message = h("p", { class: "ct-sign-in__error", role: "alert", id: "ct-password-error" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-sign-in__submit", type: "submit" }, t("account.setPassword"));
    const form = h(
      "form",
      { class: "ct-card ct-sign-in__form", novalidate: true, "aria-describedby": "ct-password-error" },
      h("h1", { class: "ct-sign-in__title", tabindex: "-1" }, t("account.setNewPassword")),
      h("p", { class: "ct-sign-in__subtitle" }, t("account.mustChangeIntro", { login: user.login })),
      h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: current.id }, t("account.currentOrTemporary")), current),
      ...fresh.elements,
      message,
      submit,
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--quiet",
          onclick: () => {
            signOut()
              .catch(() => {})
              .finally(() => navigate("/login", { replace: true }));
          },
        },
        t("nav.signOut"),
      ),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      message.textContent = "";
      let password;
      try {
        if (!current.value) {
          current.setAttribute("aria-invalid", "true");
          throw new FormError(t("error.required"));
        }
        current.removeAttribute("aria-invalid");
        password = fresh.read();
      } catch (e) {
        message.textContent = e instanceof FormError ? e.message : t("error.unknown");
        return;
      }
      submit.disabled = true;
      try {
        await changePassword(current.value, password);
        navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        const wrong = e instanceof ApiError && e.code === "wrong_password";
        message.textContent = e instanceof ApiError && e.code === "invalid" ? `${t("error.invalid")} ${t("error.details", { details: e.message })}` : t(errorMessageKey(e));
        if (wrong) {
          current.value = "";
          current.setAttribute("aria-invalid", "true");
          current.focus();
        }
        submit.disabled = false;
      }
    });
    render(this, h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), form));
    current.focus();
  }
}
