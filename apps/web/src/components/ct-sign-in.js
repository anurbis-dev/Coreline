// Sign-in page on the cookie session API (POST /api/auth/login). On a developer's machine with local sign-in
// (ADR-0029) it signs in by itself, except right after a sign-out in this tab, where it offers a button.

import { t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { navigate, safeNext } from "../lib/router.js";
import { localLogin, signIn, signInLocally, signedOutHere } from "../lib/session.js";

export class CtSignIn extends HTMLElement {
  connectedCallback() {
    document.title = `${t("signIn.title")} · ${t("app.name")}`;
    const login = h("input", {
      class: "ct-input",
      id: "ct-sign-in-login",
      name: "username",
      autocomplete: "username",
      autocapitalize: "none",
      spellcheck: "false",
      required: true,
      maxlength: 64,
    });
    const password = h("input", {
      class: "ct-input",
      id: "ct-sign-in-password",
      name: "password",
      type: "password",
      autocomplete: "current-password",
      required: true,
      maxlength: 1000,
    });
    const reveal = h("button", {
      class: "ct-button ct-button--quiet ct-sign-in__reveal",
      type: "button",
      "aria-controls": "ct-sign-in-password",
      "aria-pressed": "false",
      onclick: () => {
        const show = password.type === "password";
        password.type = show ? "text" : "password";
        reveal.setAttribute("aria-pressed", String(show));
        reveal.textContent = t(show ? "signIn.hidePassword" : "signIn.showPassword");
      },
    }, t("signIn.showPassword"));
    const message = h("p", { class: "ct-sign-in__error", role: "alert", id: "ct-sign-in-error" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-sign-in__submit", type: "submit" }, t("signIn.submit"));

    const form = h(
      "form",
      { class: "ct-card ct-sign-in__form", novalidate: true, "aria-describedby": "ct-sign-in-error" },
      h("h1", { class: "ct-sign-in__title" }, t("signIn.title")),
      h("p", { class: "ct-sign-in__subtitle" }, t("signIn.subtitle")),
      h("label", { class: "ct-label", for: "ct-sign-in-login" }, t("signIn.login")),
      login,
      h("label", { class: "ct-label", for: "ct-sign-in-password" }, t("signIn.password")),
      h("div", { class: "ct-sign-in__password" }, password, reveal),
      message,
      submit,
    );

    /** @param {string} text */
    const showError = (text) => {
      message.textContent = text;
    };

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const empty = [login, password].find((input) => input.value.trim() === "");
      if (empty) {
        showError(t("error.required"));
        empty.setAttribute("aria-invalid", "true");
        empty.focus();
        return;
      }
      login.removeAttribute("aria-invalid");
      password.removeAttribute("aria-invalid");
      showError("");
      submit.disabled = true;
      submit.textContent = t("signIn.submitting");
      try {
        await signIn(login.value.trim(), password.value);
        navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        const wrong = e instanceof ApiError && e.code === "unauthorized";
        showError(t(wrong ? "error.wrongCredentials" : errorMessageKey(e)));
        if (wrong) {
          password.value = "";
          password.setAttribute("aria-invalid", "true");
          password.focus();
        }
        submit.disabled = false;
        submit.textContent = t("signIn.submit");
      }
    });

    const local = h("div", { class: "ct-sign-in__local", hidden: true });
    render(this, h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), local, form));
    login.focus();
    void this.offerLocal(local, showError);
  }

  /**
   * @param {HTMLElement} box
   * @param {(text: string) => void} showError
   */
  async offerLocal(box, showError) {
    const name = await localLogin();
    if (!name || !this.isConnected) return;
    const go = async () => {
      try {
        await signInLocally();
        navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        showError(t(errorMessageKey(e)));
      }
    };
    if (!signedOutHere()) {
      await go();
      return;
    }
    render(box, h("button", { class: "ct-button ct-button--primary ct-sign-in__submit", type: "button", onclick: () => void go() }, t("signIn.continueAs", { login: name })));
    box.hidden = false;
  }
}
