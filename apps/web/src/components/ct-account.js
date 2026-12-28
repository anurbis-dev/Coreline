// "My account" (ADR-0054): every user's own system fields, a password change, and their sessions and API keys.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText, FormError } from "../lib/form.js";
import { changeLanguage, changePassword } from "../lib/session.js";
import { chooseLanguage, languageChoices } from "../lib/language-menu.js";
import { showMessage } from "../ui/toast.js";
import { accountFacts, keyList, newPasswordInputs, sessionList } from "./account-view.js";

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
        h("h2", { class: "ct-section-title" }, t("account.apiKeys")),
        h("p", { class: "ct-muted" }, t("account.apiKeysIntro")),
        keyList(account.apiKeys, (k) => api("DELETE", `/auth/api-keys/${k.id}`).then(redraw)),
      ),
    ];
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
