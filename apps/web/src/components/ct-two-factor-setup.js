// "Set up two-factor authentication" (ADR-0114): the only page a session sees while the studio requires a second
// factor and the account has none. The session was just started with the password, so it is not asked again. After
// enrolment the same session goes on to where the person was going (`?next=`).

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { navigate, safeNext } from "../lib/router.js";
import { currentUser, loadSession, signOut } from "../lib/session.js";
import { enrolment } from "./two-factor-view.js";

export class CtTwoFactorSetup extends HTMLElement {
  connectedCallback() {
    document.title = `${t("twoFactor.setUpTitle")} · ${t("app.name")}`;
    const user = currentUser();
    if (!user) return;
    const done = () =>
      void loadSession()
        .catch(() => {})
        .finally(() => navigate(safeNext(new URLSearchParams(location.search).get("next")), { replace: true }));
    render(
      this,
      h(
        "div",
        { class: "ct-sign-in" },
        h("p", { class: "ct-sign-in__brand" }, t("app.name")),
        h(
          "div",
          { class: "ct-card ct-sign-in__form ct-sign-in__form--wide" },
          h("h1", { class: "ct-sign-in__title", tabindex: "-1" }, t("twoFactor.setUpTitle")),
          h("p", { class: "ct-sign-in__subtitle" }, t("twoFactor.requiredIntro", { login: user.login })),
          enrolment({ askPassword: false, onEnabled: done }),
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
        ),
      ),
    );
  }
}
