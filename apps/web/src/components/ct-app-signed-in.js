// The page the browser lands on after signing Coreline Deck or the CLI in through the identity provider (ADR-0117): it
// says, in the person's language, whether the program is signed in and that the tab can be closed. Its address carries
// only the program and an error code, never a code or token.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { ssoErrorKey } from "./ct-sign-in.js";

/** @param {string | null} client */
export const appLabelKey = (client) => (client === "deck" ? "appSignIn.deck" : client === "cli" ? "appSignIn.cli" : "appSignIn.program");

/** Errors of the hand-off itself; provider errors use the sign-in page's messages. */
const HANDOFF_ERRORS = new Set(["invalid", "expired_token", "failed"]);

/** @param {string} code */
const errorKey = (code) => (HANDOFF_ERRORS.has(code) ? `appSignIn.error.${code === "expired_token" ? "expired" : code}` : ssoErrorKey(code));

export class CtAppSignedIn extends HTMLElement {
  connectedCallback() {
    const q = new URLSearchParams(location.search);
    const app = t(appLabelKey(q.get("app")));
    const error = q.get("error");
    const title = error ? t("appSignIn.failedTitle") : t("appSignIn.title");
    document.title = `${title} · ${t("app.name")}`;
    const card = h(
      "div",
      { class: "ct-card ct-sign-in__form", role: error ? "alert" : "status" },
      h("h1", { class: "ct-sign-in__title" }, title),
      error ? h("p", {}, t(errorKey(error))) : null,
      h("p", {}, error ? t("appSignIn.tryAgain", { app }) : t("appSignIn.close", { app })),
    );
    render(this, h("div", { class: "ct-sign-in" }, h("p", { class: "ct-sign-in__brand" }, t("app.name")), card));
  }
}
