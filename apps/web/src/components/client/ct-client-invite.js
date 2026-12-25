// The invite page (ADR-0098): /client/invite#<token>. The person sets a password, which uses up the one-time link and
// signs them in. The token stays in the fragment (never in a server log); after a successful accept it leaves the
// address too. A link that was used, expired (72 hours) or was replaced says so, with what to do next.

import { t } from "../../i18n/index.js";
import { errorMessageKey } from "../../lib/api.js";
import { clientHref, inviteFailure, inviteToken, isClientAccount } from "../../lib/client-site.js";
import { h, render } from "../../lib/dom.js";
import { errorText, FormError } from "../../lib/form.js";
import { navigate } from "../../lib/router.js";
import { newPasswordInputs } from "../account-view.js";
import { stateCard } from "./ct-client-app.js";
import { acceptInvite, currentClient } from "./client-session.js";
import { brand } from "./ct-client-sign-in.js";
import { setTitle } from "../../lib/client-branding.js";

export class CtClientInvite extends HTMLElement {
  connectedCallback() {
    setTitle(t("client.inviteTitle"));
    const token = inviteToken(location.hash);
    if (!token) return this.showInvalid(t("client.inviteMissing"));

    const inputs = newPasswordInputs(null, "ct-client-invite");
    const message = h("p", { class: "ct-client__error", role: "alert", id: "ct-client-invite-error" });
    const submit = h("button", { class: "ct-button ct-button--primary ct-client__submit", type: "submit" }, t("client.inviteSubmit"));
    const user = currentClient();
    // Someone is already signed in in this browser: accepting replaces that session, so say it first.
    const note = user ? h("p", { class: "ct-client__note", role: "note" }, t(isClientAccount(user) ? "client.inviteReplacesClient" : "client.inviteReplacesStudio", { name: user.name || user.login })) : null;
    const form = h(
      "form",
      { class: "ct-client__card ct-client__form", novalidate: true, "aria-describedby": "ct-client-invite-error" },
      h("h1", { class: "ct-client__title", tabindex: "-1" }, t("client.inviteTitle")),
      h("p", { class: "ct-client__subtitle" }, t("client.inviteSubtitle")),
      note,
      ...inputs.elements,
      message,
      submit,
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      let password;
      try {
        password = inputs.read();
      } catch (e) {
        message.textContent = e instanceof FormError ? e.message : errorText(e);
        return;
      }
      message.textContent = "";
      submit.disabled = true;
      submit.textContent = t("client.inviteSubmitting");
      try {
        await acceptInvite(token, password);
        // The token leaves the address and the history entry: the link is used up anyway.
        navigate(clientHref.home(), { replace: true });
      } catch (e) {
        const failure = inviteFailure(e);
        if (failure === "invalid") return this.showInvalid(t("client.inviteInvalid"));
        message.textContent =
          failure === "password" ? errorText(e) : failure === "busy" ? t("error.tooManyAttempts") : failure === "network" ? t("client.inviteNetwork") : t(errorMessageKey(e));
        submit.disabled = false;
        submit.textContent = t("client.inviteSubmit");
        inputs.focus();
      }
    });
    render(this, h("div", { class: "ct-client__centered" }, brand(), form));
    inputs.focus();
  }

  /** The link cannot be used: what happened, and what to do (ask the studio for a new one, or sign in). @param {string} text */
  showInvalid(text) {
    render(
      this,
      h(
        "div",
        { class: "ct-client__centered" },
        brand(),
        stateCard({ title: t("client.inviteInvalidTitle"), text, actions: [h("a", { class: "ct-button", href: clientHref.signIn() }, t("client.toSignIn"))], alert: true }),
      ),
    );
    this.querySelector("h1")?.focus();
  }
}
