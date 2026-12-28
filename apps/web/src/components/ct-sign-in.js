// Sign-in page on the cookie session API (POST /api/auth/login). On a developer's machine with local sign-in
// (ADR-0029) it signs in by itself, except right after a sign-out in this tab, where it offers a button.
// Identity providers are buttons above the password form; when the studio requires single sign-on the password form
// is folded away for break-glass accounts. A second factor is asked in place of the form (ADR-0114).

import { t } from "../i18n/index.js";
import { ApiError, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { navigate, safeNext } from "../lib/router.js";
import { completeSignIn, localLogin, signIn, signInLocally, signInProviders, signedOutHere } from "../lib/session.js";
import { codeInput } from "./two-factor-view.js";

/** Codes the provider round trip sends back in `?sso_error=`, with their messages; anything else is generic. */
const SSO_ERRORS = new Set(["no_account", "account_inactive", "domain_not_allowed", "provider_denied", "invalid_state", "provider_unreachable", "too_many_attempts", "provider_disabled"]);

/** @param {string} code */
export const ssoErrorKey = (code) => (SSO_ERRORS.has(code) ? `signIn.sso.${code}` : "signIn.sso.failed");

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

    const providers = h("div", { class: "ct-sign-in__providers", hidden: true });
    const fields = h(
      "div",
      { class: "ct-sign-in__fields" },
      h("label", { class: "ct-label", for: "ct-sign-in-login" }, t("signIn.login")),
      login,
      h("label", { class: "ct-label", for: "ct-sign-in-password" }, t("signIn.password")),
      h("div", { class: "ct-sign-in__password" }, password, reveal),
      submit,
    );
    const form = h(
      "form",
      { class: "ct-card ct-sign-in__form", novalidate: true, "aria-describedby": "ct-sign-in-error" },
      h("h1", { class: "ct-sign-in__title" }, t("signIn.title")),
      h("p", { class: "ct-sign-in__subtitle" }, t("signIn.subtitle")),
      providers,
      message,
      fields,
    );
    const ssoError = new URLSearchParams(location.search).get("sso_error");
    if (ssoError) message.textContent = t(ssoErrorKey(ssoError));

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
        const result = await signIn(login.value.trim(), password.value);
        if ("challenge" in result) {
          this.secondFactor(form, result.challenge);
          return;
        }
        navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        const wrong = e instanceof ApiError && e.code === "unauthorized";
        const sso = e instanceof ApiError && e.code === "sso_required";
        showError(t(wrong ? "error.wrongCredentials" : sso ? "signIn.ssoRequiredError" : errorMessageKey(e)));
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
    void this.offerProviders(providers, fields, login);
  }

  /**
   * Provider buttons; with SSO required the password fields fold under a "use a password" button (break-glass).
   * @param {HTMLElement} box
   * @param {HTMLElement} fields
   * @param {HTMLInputElement} login
   */
  async offerProviders(box, fields, login) {
    const { providers, ssoRequired } = await signInProviders();
    if (!this.isConnected || providers.length === 0) return;
    const next = safeNext(new URLSearchParams(location.search).get("next"));
    const buttons = providers.map((p) =>
      h(
        "button",
        {
          type: "button",
          class: ssoRequired ? "ct-button ct-button--primary ct-sign-in__submit" : "ct-button ct-sign-in__submit",
          onclick: (/** @type {Event} */ e) => {
            const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
            b.disabled = true;
            b.textContent = t("signIn.sso.redirecting", { name: p.name });
            // A full page load: the provider's page, then back through the server's callback.
            location.assign(`/api/auth/oidc/${encodeURIComponent(p.key)}/start?next=${encodeURIComponent(next)}`);
          },
        },
        t("signIn.sso.with", { name: p.name }),
      ),
    );
    if (ssoRequired) {
      fields.hidden = true;
      const usePassword = h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--quiet ct-sign-in__alt",
          "aria-expanded": "false",
          onclick: () => {
            fields.hidden = false;
            usePassword.remove();
            login.focus();
          },
        },
        t("signIn.sso.usePassword"),
      );
      render(box, ...buttons, h("p", { class: "ct-muted ct-sign-in__note" }, t("signIn.sso.requiredNote")), usePassword);
      /** @type {HTMLButtonElement} */ (buttons[0]).focus();
    } else {
      render(box, ...buttons, h("p", { class: "ct-sign-in__or" }, h("span", {}, t("signIn.sso.or"))));
    }
    box.hidden = false;
  }

  /**
   * The second step: a code from the authenticator app, or a recovery code (ADR-0114).
   * @param {HTMLFormElement} form
   * @param {string} challenge
   */
  secondFactor(form, challenge) {
    let recovery = false;
    const code = codeInput("ct-sign-in-code");
    const label = h("label", { class: "ct-label", for: code.id }, t("signIn.twoFactor.code"));
    const hint = h("p", { class: "ct-form__hint ct-muted" }, t("signIn.twoFactor.codeHint"));
    const message = h("p", { class: "ct-sign-in__error", role: "alert", id: "ct-sign-in-error" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-sign-in__submit", type: "submit" }, t("signIn.twoFactor.verify"));
    const toggle = h(
      "button",
      {
        type: "button",
        class: "ct-button ct-button--quiet ct-sign-in__alt",
        onclick: () => {
          recovery = !recovery;
          code.value = "";
          code.removeAttribute("aria-invalid");
          message.textContent = "";
          code.setAttribute("inputmode", recovery ? "text" : "numeric");
          code.setAttribute("autocomplete", recovery ? "off" : "one-time-code");
          code.maxLength = recovery ? 20 : 7;
          code.removeAttribute("pattern");
          if (!recovery) code.setAttribute("pattern", "[0-9 ]*");
          label.textContent = t(recovery ? "signIn.twoFactor.recoveryCode" : "signIn.twoFactor.code");
          hint.textContent = t(recovery ? "signIn.twoFactor.recoveryHint" : "signIn.twoFactor.codeHint");
          toggle.textContent = t(recovery ? "signIn.twoFactor.useApp" : "signIn.twoFactor.useRecovery");
          code.focus();
        },
      },
      t("signIn.twoFactor.useRecovery"),
    );
    const back = h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => location.reload() }, t("signIn.twoFactor.back"));
    const step = h(
      "form",
      { class: "ct-card ct-sign-in__form", novalidate: true, "aria-describedby": "ct-sign-in-error" },
      h("h1", { class: "ct-sign-in__title", tabindex: "-1" }, t("signIn.twoFactor.title")),
      h("p", { class: "ct-sign-in__subtitle" }, t("signIn.twoFactor.intro")),
      label,
      code,
      hint,
      message,
      submit,
      toggle,
      back,
    );
    step.addEventListener("submit", async (event) => {
      event.preventDefault();
      const value = recovery ? code.value.trim() : code.value.replace(/\s/g, "");
      if (recovery ? !value : !/^\d{6}$/.test(value)) {
        message.textContent = t(recovery ? "error.required" : "twoFactor.codeShape");
        code.setAttribute("aria-invalid", "true");
        code.focus();
        return;
      }
      code.removeAttribute("aria-invalid");
      message.textContent = "";
      submit.disabled = true;
      submit.textContent = t("twoFactor.checking");
      try {
        await completeSignIn(challenge, recovery ? { recoveryCode: value } : { code: value });
        navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true });
      } catch (e) {
        const c = e instanceof ApiError ? e.code : "";
        submit.disabled = false;
        submit.textContent = t("signIn.twoFactor.verify");
        if (c === "invalid_challenge") {
          // The sign-in expired or ran out of tries: back to the password, with the reason.
          message.textContent = t("signIn.twoFactor.expired");
          submit.disabled = true;
          return;
        }
        message.textContent = t(c === "wrong_code" ? (recovery ? "signIn.twoFactor.wrongRecovery" : "twoFactor.wrongCode") : errorMessageKey(e));
        code.select();
      }
    });
    form.replaceWith(step);
    code.focus();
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
