// Admin panel, web pages section (ADR-0103 slice 4): the hosts a dashboard's web page widget may show. Only these are
// framed (the app page's CSP `frame-src` lists the same hosts); a widget pointing elsewhere says so on its card. One
// host is added or removed at a time on the server, so two administrators editing at once both keep their changes.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { forgetUiSettings } from "../lib/ui-settings.js";
import { normalizeEmbedHost } from "/shared/embed.ts";
import { button } from "./admin-schema.js";

/** @param {HTMLElement} el */
export async function renderEmbedHosts(el) {
  /** @type {string[]} */
  let hosts = (await api("GET", "/embed-hosts")).hosts ?? [];
  const status = h("p", { class: "ct-muted", role: "status" });
  const list = h("ul", { class: "ct-list" });
  const input = /** @type {HTMLInputElement} */ (
    h("input", { class: "ct-input", type: "text", inputmode: "url", required: true, maxlength: 300, spellcheck: "false", placeholder: t("embedHosts.placeholder"), "aria-label": t("embedHosts.host") })
  );
  let busy = false;

  /**
   * Runs one change with its state shown until the server answers; the list is redrawn from the answer.
   * @param {string} working
   * @param {() => Promise<{ hosts: string[] }>} call
   * @param {string} done
   */
  const change = async (working, call, done) => {
    if (busy) return false;
    busy = true;
    el.querySelectorAll("button").forEach((b) => (b.disabled = true));
    status.className = "ct-muted";
    status.setAttribute("role", "status");
    status.textContent = working;
    try {
      hosts = (await call()).hosts;
      // Pages read the list from the ui settings: the next load takes the new one.
      forgetUiSettings();
      status.textContent = done;
      return true;
    } catch (e) {
      status.className = "ct-form__error";
      status.setAttribute("role", "alert");
      status.textContent = errorText(e);
      return false;
    } finally {
      busy = false;
      draw();
    }
  };

  const draw = () => {
    render(
      list,
      hosts.length
        ? hosts.map((host) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h("div", { class: "ct-admin__main" }, h("span", { class: "ct-admin__name ct-num" }, host), host.startsWith("*.") ? h("span", { class: "ct-badge" }, t("embedHosts.subdomains")) : null),
              h(
                "div",
                { class: "ct-admin__actions" },
                button(t("form.remove"), () => void change(t("embedHosts.removing", { host }), () => api("DELETE", `/embed-hosts/${encodeURIComponent(host)}`), t("embedHosts.removed", { host }))),
              ),
            ),
          )
        : [h("li", { class: "ct-list__item ct-muted" }, t("embedHosts.empty"))],
    );
    el.querySelectorAll("button").forEach((b) => (b.disabled = busy));
  };

  const add = async (/** @type {Event} */ e) => {
    e.preventDefault();
    const host = normalizeEmbedHost(input.value);
    if (!host) {
      status.className = "ct-form__error";
      status.setAttribute("role", "alert");
      status.textContent = t("embedHosts.invalid");
      return;
    }
    if (await change(t("embedHosts.adding", { host }), () => api("POST", "/embed-hosts", { host }), t("embedHosts.added", { host }))) input.value = "";
  };

  draw();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.embedHosts"))),
    h("p", { class: "ct-muted" }, t("embedHosts.intro")),
    h("form", { class: "ct-calendar__add", onsubmit: add }, input, h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("embedHosts.add"))),
    status,
    list,
  );
}
