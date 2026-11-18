// The page for an address nothing answers to.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";

export class CtNotFound extends HTMLElement {
  connectedCallback() {
    document.title = `${t("notFound.title")} · ${t("app.name")}`;
    render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notFound.title")), h("p", {}, h("a", { href: "/" }, t("notFound.back"))));
  }
}
