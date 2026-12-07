// "Download Coreline Deck" (ADR-0053): the installer for this computer first, the steps in plain words, and a link that
// starts Deck with the sign-in form filled in for this server. Every other installer below.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { detectVisitor, installSteps, pickInstaller, signInLink } from "../lib/deck-download.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { BYTE_UNITS, displayValue } from "../lib/admin-settings.js";
import { DECKS_EVENT, realtime } from "../lib/realtime.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {import("../lib/deck-download.js").Installer} Installer
 * @typedef {{ channel: string, release: { version: string, notes: string, publishedAt: string, installers: Installer[] } | null }} Downloads
 */

/** What the browser says about the computer; client hints add the architecture where the browser has them. */
async function visitor() {
  const data = /** @type {any} */ (navigator).userAgentData;
  /** @type {{ architecture?: string, bitness?: string }} */
  let hints = {};
  try {
    hints = data?.getHighEntropyValues ? await data.getHighEntropyValues(["architecture", "bitness"]) : {};
  } catch {
    // Without hints the user agent string decides.
  }
  return detectVisitor({
    userAgent: navigator.userAgent,
    hintPlatform: data?.platform,
    ...(hints.architecture ? { hintArch: hints.architecture } : {}),
    ...(hints.bitness ? { hintBitness: hints.bitness } : {}),
    touchPoints: navigator.maxTouchPoints,
  });
}

/** "115 MB" @param {number} bytes */
function formatBytes(bytes) {
  const { amount, unit } = displayValue(bytes, BYTE_UNITS);
  return t(unit.amount, { count: amount });
}

/** @param {Installer} i */
const installerName = (i) => t(`deck.kind.${i.kind}`, { arch: i.arch ?? "" });

export class CtDeck extends HTMLElement {
  onDecks = () => this.drawRunning();
  running = h("p", { class: "ct-deck-page__running", role: "status", hidden: true });

  connectedCallback() {
    document.title = `${t("deck.page.title")} · ${t("app.name")}`;
    render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("deck.page.title")), h("p", { class: "ct-muted" }, t("app.loading")));
    realtime.addEventListener(DECKS_EVENT, this.onDecks);
    void this.draw();
  }

  disconnectedCallback() {
    realtime.removeEventListener(DECKS_EVENT, this.onDecks);
  }

  /** Says so when a Deck of this person is online already (ADR-0050 presence). */
  drawRunning() {
    const names = [...realtime.decks.values()].map((d) => d.name);
    this.running.hidden = names.length === 0;
    this.running.textContent = names.length ? t("deck.page.running", { names: names.join(", ") }) : "";
  }

  async draw() {
    const title = h("h1", { class: "ct-page-title", tabindex: "-1" }, t("deck.page.title"));
    const intro = h("p", { class: "ct-deck-page__intro" }, t("deck.page.intro"));
    /** @type {Downloads} */
    let downloads;
    try {
      downloads = await api("GET", "/deck/downloads");
    } catch (e) {
      render(this, title, intro, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)));
      return;
    }
    this.drawRunning();
    const release = downloads.release;
    if (!release || release.installers.length === 0) {
      render(
        this,
        title,
        intro,
        h("p", { class: "ct-deck-page__empty" }, t("deck.page.none")),
        currentUser()?.isAdmin ? h("p", {}, h("a", { href: "/admin/deck" }, t("deck.page.publishHere"))) : null,
      );
      return;
    }
    const who = await visitor();
    const { recommended, others } = pickInstaller(release.installers, who);
    const download = (/** @type {Installer} */ i, /** @type {string} */ cls) =>
      h("a", { class: cls, href: i.url, download: i.name }, t("deck.page.download", { what: installerName(i) }));
    const connect = h("a", { class: "ct-button", href: signInLink(location.origin) }, t("deck.page.connect"));
    const steps = recommended
      ? h(
          "ol",
          { class: "ct-deck-page__steps" },
          h("li", {}, t("deck.page.stepDownload")),
          installSteps(recommended.kind).map((key) =>
            key === "deck.page.stepConnect"
              ? h("li", {}, h("p", {}, t(key)), h("p", { class: "ct-deck-page__connect" }, connect), h("p", { class: "ct-muted" }, t("deck.page.orType"), " ", h("code", {}, location.origin)))
              : h("li", {}, t(key, { file: recommended.name })),
          ),
        )
      : null;
    render(
      this,
      title,
      intro,
      this.running,
      recommended
        ? h(
            "section",
            { class: "ct-deck-page__main", "aria-label": t("deck.page.forThis") },
            h("p", {}, download(recommended, "ct-button ct-button--primary ct-deck-page__download")),
            h("p", { class: "ct-muted" }, t("deck.page.version", { version: release.version, size: formatBytes(recommended.size) })),
            h("h2", { class: "ct-section-title" }, t("deck.page.steps")),
            steps,
            h("p", { class: "ct-muted" }, t("deck.page.updates")),
          )
        : h("p", { class: "ct-deck-page__empty" }, t(who.os === "mobile" ? "deck.page.mobile" : "deck.page.noMatch")),
      others.length
        ? h(
            "section",
            { class: "ct-deck-page__others" },
            h("h2", { class: "ct-section-title" }, t(recommended ? "deck.page.others" : "deck.page.all")),
            h(
              "ul",
              { class: "ct-list" },
              others.map((i) => h("li", { class: "ct-list__item" }, download(i, ""), " ", h("span", { class: "ct-muted" }, formatBytes(i.size)))),
            ),
            others.some((i) => i.kind === "deb" || i.kind === "rpm") ? h("p", { class: "ct-muted" }, t("deck.page.linuxPackages")) : null,
            recommended ? null : h("p", {}, connect),
          )
        : null,
    );
  }
}
