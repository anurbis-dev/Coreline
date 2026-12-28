// "My account" (ADR-0054): every user's own system fields, a password change, and their sessions and API keys.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText, FormError, openForm } from "../lib/form.js";
import { changeLanguage, changePassword } from "../lib/session.js";
import { chooseLanguage, languageChoices } from "../lib/language-menu.js";
import { showMessage } from "../ui/toast.js";
import { accountFacts, identityList, keyList, newPasswordInputs, sessionList, showSecretOnce } from "./account-view.js";
import { codeInput, enrolment, recoveryCodesView } from "./two-factor-view.js";

/** @typedef {import("../lib/account.js").Account} Account */

export class CtAccount extends HTMLElement {
  connectedCallback() {
    document.title = `${t("account.mine")} · ${t("app.name")}`;
    void this.draw();
  }

  async draw() {
    const body = h("div", { class: "ct-account" }, h("p", { class: "ct-muted", role: "status" }, t("app.loading")));
    if (!this.firstChild) render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("account.mine")), body);
    else this.querySelector(".ct-account")?.replaceWith(body);
    try {
      /** @type {{ account: Account }} */
      const { account } = await api("GET", "/auth/account");
      if (!this.isConnected) return;
      render(body, ...this.sections(account));
    } catch (e) {
      render(body, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)));
    }
  }

  /**
   * The interface language (ADR-0115): saved on the server at once; the page reloads when the language shown changes.
   * @param {Account} account
   */
  languageField(account) {
    let chosen = /** @type {{ language?: string | null }} */ (account.user).language ?? null;
    const select = /** @type {HTMLSelectElement} */ (
      h(
        "select",
        { class: "ct-input", id: "ct-account-language" },
        ...languageChoices().map(({ value, label }) => h("option", { value: value ?? "", selected: value === chosen }, label)),
      )
    );
    select.addEventListener("change", async () => {
      select.disabled = true;
      if (await chooseLanguage(select.value || null, changeLanguage)) chosen = select.value || null;
      else select.value = chosen ?? "";
      select.disabled = false;
    });
    return h(
      "div",
      { class: "ct-form__field" },
      h("label", { class: "ct-label", for: select.id }, t("language.label")),
      select,
      h("p", { class: "ct-muted" }, t("language.hint")),
    );
  }

  /** @param {Account} account */
  sections(account) {
    const redraw = () => void this.draw();
    const others = account.sessions.filter((s) => !s.current).length;
    return [
      h("section", { class: "ct-account__section" }, h("h2", { class: "ct-section-title" }, t("account.details")), accountFacts(account)),
      h("section", { class: "ct-account__section" }, h("h2", { class: "ct-section-title" }, t("account.changePassword")), this.passwordForm(account, redraw)),
      // Two-factor authentication protects password sign-in (ADR-0114): shown for studio accounts with a password.
      account.password.set && account.user.kind !== "client"
        ? h("section", { class: "ct-account__section" }, h("h2", { class: "ct-section-title" }, t("twoFactor.title")), this.twoFactorSection(account, redraw))
        : null,
      account.identities?.length
        ? h("section", { class: "ct-account__section" }, h("h2", { class: "ct-section-title" }, t("account.identities")), h("p", { class: "ct-muted" }, t("account.identitiesIntro")), identityList(account.identities, null))
        : null,
      h("section", { class: "ct-account__section" }, h("h2", { class: "ct-section-title" }, t("language.title")), this.languageField(account)),
      h(
        "section",
        { class: "ct-account__section" },
        h(
          "div",
          { class: "ct-admin__bar" },
          h("h2", { class: "ct-section-title" }, t("account.sessions")),
          others
            ? h(
                "button",
                { type: "button", class: "ct-button", onclick: () => void api("DELETE", "/auth/sessions").then(redraw, redraw) },
                t("account.signOutOthers"),
              )
            : null,
        ),
        sessionList(account.sessions, (s) => (s.current ? null : () => api("DELETE", `/auth/sessions/${s.id}`).then(redraw))),
      ),
      h(
        "section",
        { class: "ct-account__section" },
        h(
          "div",
          { class: "ct-admin__bar" },
          h("h2", { class: "ct-section-title" }, t("account.apiKeys")),
          h("button", { type: "button", class: "ct-button", onclick: () => void this.newKey(redraw) }, t("account.newKey")),
        ),
        h("p", { class: "ct-muted" }, t("account.apiKeysIntro")),
        keyList(account.apiKeys, (k) => api("DELETE", `/auth/api-keys/${k.id}`).then(redraw)),
      ),
    ];
  }

  /**
   * A new API key, shown once (ADR-0114: how an account that signs in through its provider gets one for the CLI,
   * scripts or Deck).
   * @param {() => void} done
   */
  async newKey(done) {
    /** @type {{ token: string } | null} */
    let created = null;
    const ok = await openForm({
      title: t("account.newKey"),
      fields: [{ key: "name", label: t("account.keyName"), type: "text", required: true, hint: t("account.keyNameHint") }],
      submitLabel: t("account.createKey"),
      submit: async (v) => {
        const name = String(v.name ?? "").trim();
        if (!name) throw new FormError(t("error.required"));
        created = await api("POST", "/auth/api-keys", { name });
      },
    });
    if (ok && created) {
      await showSecretOnce(t("account.newKey"), /** @type {{ token: string }} */ (created).token, t("account.keyNote"));
      done();
    }
  }

  /**
   * Off: a button that starts enrolment in place. On: when it was turned on, recovery codes left, new codes, turning it
   * off (refused while the studio requires it).
   * @param {Account} account
   * @param {() => void} redraw
   */
  twoFactorSection(account, redraw) {
    const tf = account.twoFactor;
    const box = h("div", {});
    if (!tf.enabled) {
      const start = h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--primary",
          onclick: () => render(box, enrolment({ askPassword: true, onEnabled: redraw, onCancel: redraw })),
        },
        t("twoFactor.setUp"),
      );
      render(box, h("p", { class: "ct-muted" }, t(tf.required ? "twoFactor.offRequired" : "twoFactor.offIntro")), h("div", { class: "ct-form__actions" }, start));
      return box;
    }
    const message = h("p", { class: "ct-form__error", role: "alert" });
    const askCode = async (/** @type {string} */ title, /** @type {boolean} */ withPassword, /** @type {(v: Record<string, string>) => Promise<unknown>} */ run, /** @type {boolean} */ danger) => {
      const code = codeInput("ct-account-2fa-code");
      return openForm({
        title,
        danger,
        fields: [
          ...(withPassword ? [/** @type {const} */ ({ key: "password", label: t("account.currentPassword"), type: "password", required: true })] : []),
          { key: "code", label: t("twoFactor.codeLabel"), type: "custom", element: code, read: () => code.value.replace(/\s/g, "") },
        ],
        submitLabel: title,
        submit: async (v) => {
          if (!/^\d{6}$/.test(v.code)) throw new FormError(t("twoFactor.codeShape"));
          if (withPassword && !v.password) throw new FormError(t("error.required"));
          try {
            await run(v);
          } catch (err) {
            if (err instanceof ApiError && err.code === "wrong_code") throw new FormError(t("twoFactor.wrongCode"));
            if (err instanceof ApiError && err.code === "wrong_password") throw new FormError(t("error.wrongPassword"));
            throw err;
          }
        },
      });
    };
    const replaceCodes = async () => {
      /** @type {string[]} */
      let codes = [];
      const ok = await askCode(t("twoFactor.newCodes"), false, async (v) => (codes = (await api("POST", "/auth/2fa/recovery-codes", { code: v.code })).recoveryCodes), false);
      if (ok) render(box, recoveryCodesView(codes, redraw));
    };
    const turnOff = async () => {
      const ok = await askCode(t("twoFactor.turnOff"), true, (v) => api("POST", "/auth/2fa/disable", { password: v.password, code: v.code }), true);
      if (ok) {
        showMessage(t("twoFactor.turnedOff"));
        redraw();
      }
    };
    render(
      box,
      h("p", {}, h("span", { class: "ct-badge ct-badge--on" }, t("twoFactor.on")), " ", t("twoFactor.onSince", { at: new Date(/** @type {string} */ (tf.enabledAt)).toLocaleDateString() })),
      h("p", { class: tf.recoveryCodesLeft <= 2 ? "ct-form__error" : "ct-muted" }, t("twoFactor.codesLeft", { count: tf.recoveryCodesLeft })),
      tf.required ? h("p", { class: "ct-muted" }, t("twoFactor.requiredByStudio")) : null,
      message,
      h(
        "div",
        { class: "ct-form__actions" },
        h("button", { type: "button", class: "ct-button", onclick: () => void replaceCodes() }, t("twoFactor.newCodes")),
        tf.required ? null : h("button", { type: "button", class: "ct-button ct-button--danger", onclick: () => void turnOff() }, t("twoFactor.turnOff")),
      ),
    );
    return box;
  }

  /**
   * Current password (when there is one and the user is not an administrator), the new one twice, and whether to
   * sign out elsewhere.
   * @param {Account} account
   * @param {() => void} done
   */
  passwordForm(account, done) {
    const hasPassword = account.password.set;
    // Administrators set any password without the current one, their own included (ADR-0054); the server agrees.
    const askCurrent = hasPassword && !account.user.isAdmin;
    const current = h("input", { class: "ct-input", id: "ct-account-current", type: "password", autocomplete: "current-password", maxlength: 1000 });
    const fresh = newPasswordInputs(account.user.login, "ct-account");
    const others = h("input", { type: "checkbox", checked: true });
    const message = h("p", { class: "ct-form__error", role: "alert" });
    const submit = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t(hasPassword ? "account.changePassword" : "account.setPassword"));
    const form = h(
      "form",
      { class: "ct-form ct-account__form", novalidate: true },
      askCurrent
        ? h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: current.id }, t("account.currentPassword")), current)
        : h("p", { class: "ct-muted" }, t(hasPassword ? "account.adminNoCurrent" : "account.noPasswordYet")),
      ...fresh.elements,
      h("label", { class: "ct-check" }, others, t("account.signOutOthersToo")),
      message,
      h("div", { class: "ct-form__actions" }, submit),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      message.textContent = "";
      let password;
      try {
        if (askCurrent && !current.value) throw new FormError(t("error.required"));
        password = fresh.read();
      } catch (err) {
        message.textContent = err instanceof FormError ? err.message : t("error.unknown");
        return;
      }
      submit.disabled = true;
      try {
        await changePassword(askCurrent ? current.value : null, password, others.checked);
        showMessage(t("account.passwordUpdated"));
        done();
      } catch (err) {
        message.textContent = err instanceof ApiError && err.code === "wrong_password" ? t("error.wrongPassword") : errorText(err);
        submit.disabled = false;
      }
    });
    return form;
  }
}
