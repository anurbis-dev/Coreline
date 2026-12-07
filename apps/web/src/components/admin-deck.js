// Admin panel, Coreline Deck (ADR-0053, ADR-0056): what each channel serves, the kept releases, uploading a build,
// publishing a release to a channel (optionally as required: Decks below it update at once), promoting the beta
// release to stable, rolling a channel back, who follows which channel (people and workstations), and the oldest Deck
// the server accepts.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { BYTE_UNITS, displayValue } from "../lib/admin-settings.js";
import { h, render } from "../lib/dom.js";
import { FormError, openForm } from "../lib/form.js";
import { formatDateTime } from "../lib/format.js";
import { uploadFile } from "../lib/thumbnails.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {{ name: string, platform: string, arch: string | null, kind: string, size: number }} ReleaseFile
 * @typedef {{ id: number, version: string, notes: string, createdAt: string, createdBy: { id: number, name: string } | null, channels: string[], files: ReleaseFile[] }} Release
 * @typedef {{ name: string, version: string, requiredVersion: string | null, updatedAt: string, updatedBy: { id: number, name: string } | null }} Channel
 * @typedef {{ id: number, login: string, name: string }} Person
 * @typedef {{
 *   studio: string,
 *   users: Array<{ user: Person, channel: string, updatedAt: string, updatedBy: { id: number, name: string } | null }>,
 *   devices: Array<{ device: string, name: string, user: Person | null, version: string, platform: string | null, arch: string | null, lastSeen: string, channel: string | null }>,
 * }} Assignments
 */

const CHANNEL_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** Files a release may carry; the server checks again. */
const RELEASE_FILE = /^(latest(-mac|-linux(-arm64)?)?\.yml|.+\.(exe|dmg|zip|AppImage|deb|rpm)(\.blockmap)?)$/i;

/** @param {number} bytes */
function bytesText(bytes) {
  const { amount, unit } = displayValue(bytes, BYTE_UNITS);
  return t(unit.amount, { count: amount });
}

/** @param {Release} r */
function platformsText(r) {
  const installers = r.files.filter((f) => ["nsis", "dmg", "appimage", "deb", "rpm"].includes(f.kind));
  return installers.length ? installers.map((f) => t(`deck.kind.${f.kind}`, { arch: f.arch ?? "" })).join(", ") : t("deckAdmin.noInstallers");
}

/**
 * @param {HTMLElement} el
 * @param {string} [message] the result of the last change
 */
export async function renderDeck(el, message = "") {
  /** @type {{ releases: Release[], channels: Channel[], keep: number }} */
  const data = await api("GET", "/admin/deck/releases");
  /** @type {{ settings: Record<string, unknown> }} */
  const { settings } = await api("GET", "/settings");
  /** @type {Assignments} */
  const who = await api("GET", "/admin/deck/assignments");
  const redraw = (/** @type {string} */ text = "") => reload(el, () => renderDeck(el, text));
  const channelNames = [...new Set(["stable", "beta", ...data.channels.map((c) => c.name), ...who.users.map((u) => u.channel), ...who.devices.flatMap((d) => (d.channel ? [d.channel] : []))])];

  /**
   * Publishing a release to a channel, rolling the channel back, or promoting the beta release to stable; optionally
   * as required, so Decks below it on that channel update at once (ADR-0056).
   * @param {Release} r
   * @param {string} channel
   * @param {boolean} [promote]
   */
  const publish = async (r, channel, promote = false) => {
    const current = data.channels.find((c) => c.name === channel);
    const older = current && current.version !== r.version && data.releases.findIndex((x) => x.version === r.version) > data.releases.findIndex((x) => x.version === current.version);
    const kind = promote ? "promote" : older ? "rollback" : "publish";
    const ok = await openForm({
      title: t(`deckAdmin.${kind}Title`, { version: r.version, channel }),
      submitLabel: t(`deckAdmin.${kind}`),
      fields: [
        { key: "text", label: t(`deckAdmin.${kind}Text`, { version: r.version, channel, current: current?.version ?? "" }), type: "custom", element: h("span"), read: () => null },
        { key: "mandatory", label: t("deckAdmin.mandatory"), hint: t("deckAdmin.mandatoryHint"), type: "checkbox", value: false },
      ],
      submit: (v) => api("PUT", `/admin/deck/channels/${encodeURIComponent(channel)}`, { version: r.version, ...(v.mandatory ? { mandatory: true } : {}) }),
    });
    if (ok) redraw(t(promote ? "deckAdmin.promoted" : "deckAdmin.published", { version: r.version, channel }));
  };

  /**
   * Puts a person or a workstation on a channel, or back on the studio channel.
   * @param {{ user: number } | { device: string }} target
   * @param {string} title
   * @param {string | null} current
   */
  const assign = async (target, title, current) => {
    const ok = await openForm({
      title,
      fields: [
        {
          key: "channel",
          label: t("deckAdmin.channel"),
          hint: t("deckAdmin.channelHelp"),
          type: "select",
          value: current ?? "",
          options: [{ value: "", label: t("deckAdmin.studioChannel", { channel: who.studio }) }, ...channelNames.filter((c) => c !== who.studio).map((c) => ({ value: c, label: c }))],
        },
      ],
      submit: (v) => api("PUT", "/admin/deck/assignments", { ...target, channel: v.channel || null }),
    });
    if (ok) redraw(t("settings.saved"));
  };

  /** Picks a person, then their channel. */
  const assignPerson = async () => {
    /** @type {{ users: Person[] }} */
    const { users } = await api("GET", "/admin/users");
    /** @type {number | null} */
    let chosen = null;
    let channel = "beta";
    const ok = await openForm({
      title: t("deckAdmin.assignPerson"),
      submitLabel: t("form.save"),
      fields: [
        { key: "user", label: t("deckAdmin.person"), type: "select", value: "", required: true, options: [{ value: "", label: "—" }, ...users.map((u) => ({ value: String(u.id), label: `${u.name} (${u.login})` }))] },
        { key: "channel", label: t("deckAdmin.channel"), hint: t("deckAdmin.channelHelp"), type: "select", value: "beta", options: channelNames.filter((c) => c !== who.studio).map((c) => ({ value: c, label: c })) },
      ],
      submit: async (v) => {
        if (!v.user) throw new FormError(t("deckAdmin.pickPerson"));
        chosen = Number(v.user);
        channel = String(v.channel);
        await api("PUT", "/admin/deck/assignments", { user: chosen, channel });
      },
    });
    if (ok) redraw(t("settings.saved"));
  };

  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.deck")),
      button(t("deckAdmin.upload"), () => void uploadRelease().then((text) => text && redraw(text))),
    ),
    h("p", { class: "ct-muted" }, t("deckAdmin.intro")),
    h("p", {}, h("a", { href: "/deck" }, t("deckAdmin.downloadPage"))),
    h("p", { role: "status" }, message),
    h("h3", { class: "ct-admin__subtitle" }, t("deckAdmin.channels")),
    data.channels.length
      ? h(
          "ul",
          { class: "ct-list" },
          data.channels.map((c) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h(
                "div",
                { class: "ct-admin__main" },
                h("code", { class: "ct-admin__name" }, c.name),
                h("span", {}, c.version),
                c.requiredVersion ? h("span", { class: "ct-badge" }, t("deckAdmin.requiredFrom", { version: c.requiredVersion })) : null,
                h("span", { class: "ct-muted" }, t("deckAdmin.since", { when: formatDateTime(c.updatedAt), who: c.updatedBy?.name ?? "—" })),
              ),
            ),
          ),
        )
      : h("p", { class: "ct-muted" }, t("deckAdmin.noChannels")),
    h("h3", { class: "ct-admin__subtitle" }, t("deckAdmin.releases", { keep: data.keep })),
    data.releases.length
      ? h(
          "ul",
          { class: "ct-list" },
          data.releases.map((r) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h(
                "div",
                { class: "ct-admin__main" },
                h("strong", { class: "ct-admin__name" }, r.version),
                r.channels.map((c) => h("span", { class: "ct-badge ct-badge--on" }, c)),
                h("span", { class: "ct-muted" }, t("deckAdmin.uploaded", { when: formatDateTime(r.createdAt), who: r.createdBy?.name ?? "—" })),
                h("span", { class: "ct-muted" }, platformsText(r)),
                r.notes ? h("span", {}, r.notes) : null,
              ),
              h(
                "div",
                { class: "ct-admin__actions" },
                r.channels.includes("stable")
                  ? null
                  : r.channels.includes("beta")
                    ? button(t("deckAdmin.promoteTo", { channel: "stable" }), () => void publish(r, "stable", true))
                    : button(t("deckAdmin.publishTo", { channel: "stable" }), () => void publish(r, "stable")),
                button(t("deckAdmin.publishOther"), () => void pickChannel(channelNames).then((channel) => { if (channel) void publish(r, channel); }), "ct-button--quiet"),
              ),
            ),
          ),
        )
      : h("p", { class: "ct-muted" }, t("deckAdmin.noReleases")),
    h("h3", { class: "ct-admin__subtitle" }, t("deckAdmin.who")),
    h("p", { class: "ct-muted" }, t("deckAdmin.channelHelp")),
    h("p", { class: "ct-muted" }, t("deckAdmin.whoText", { channel: who.studio })),
    h("h4", { class: "ct-admin__subtitle" }, t("deckAdmin.people")),
    who.users.length
      ? h(
          "ul",
          { class: "ct-list" },
          who.users.map((u) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h("div", { class: "ct-admin__main" }, h("strong", { class: "ct-admin__name" }, u.user.name), h("span", { class: "ct-muted" }, u.user.login), h("code", {}, u.channel)),
              h("div", { class: "ct-admin__actions" }, button(t("deckAdmin.changeChannel"), () => void assign({ user: u.user.id }, t("deckAdmin.channelOf", { name: u.user.name }), u.channel), "ct-button--quiet")),
            ),
          ),
        )
      : h("p", { class: "ct-muted" }, t("deckAdmin.noPeople")),
    h("p", {}, button(t("deckAdmin.assignPerson"), () => void assignPerson(), "ct-button--quiet")),
    h("h4", { class: "ct-admin__subtitle" }, t("deckAdmin.workstations")),
    who.devices.length
      ? h(
          "ul",
          { class: "ct-list" },
          who.devices.map((d) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h(
                "div",
                { class: "ct-admin__main" },
                h("strong", { class: "ct-admin__name" }, d.name),
                h("span", { class: "ct-muted" }, t("deckAdmin.workstationText", { version: d.version, who: d.user?.name ?? "—", when: formatDateTime(d.lastSeen) })),
                h("code", {}, d.channel ?? t("deckAdmin.studioChannel", { channel: who.studio })),
              ),
              h("div", { class: "ct-admin__actions" }, button(t("deckAdmin.changeChannel"), () => void assign({ device: d.device }, t("deckAdmin.channelOf", { name: d.name }), d.channel), "ct-button--quiet")),
            ),
          ),
        )
      : h("p", { class: "ct-muted" }, t("deckAdmin.noWorkstations")),
    h("h3", { class: "ct-admin__subtitle" }, t("deckAdmin.settings")),
    h("p", { class: "ct-muted" }, t("deckAdmin.settingsText", { minimum: String(settings['deck.minimumVersion'] ?? t("deckAdmin.noMinimum")), channel: String(settings['deck.channel'] ?? "stable") })),
    h("p", {}, button(t("deckAdmin.editSettings"), () => void editSettings(settings).then((saved) => saved && redraw(t("settings.saved"))))),
  );
}

/** @param {string[]} channels @returns {Promise<string | null>} */
async function pickChannel(channels) {
  /** @type {string | null} */
  let chosen = null;
  await openForm({
    title: t("deckAdmin.publishOther"),
    submitLabel: t("admin.next"),
    fields: [{ key: "channel", label: t("deckAdmin.channel"), hint: t("deckAdmin.channelHint", { channels: channels.join(", ") }), type: "text", value: "beta", required: true }],
    submit: async (v) => {
      const channel = String(v.channel).trim();
      if (!CHANNEL_RE.test(channel)) throw new FormError(t("deckAdmin.badChannel"));
      chosen = channel;
    },
  });
  return chosen;
}

/** Uploads a build's files and creates the release (published to a channel unless left empty). @returns {Promise<string | null>} */
async function uploadRelease() {
  const picker = /** @type {HTMLInputElement} */ (h("input", { type: "file", multiple: true, class: "ct-input", accept: ".exe,.dmg,.zip,.AppImage,.deb,.rpm,.yml,.blockmap" }));
  const progress = h("p", { class: "ct-muted", role: "status" });
  /** @type {string | null} */
  let result = null;
  await openForm({
    title: t("deckAdmin.upload"),
    submitLabel: t("deckAdmin.uploadSubmit"),
    fields: [
      { key: "files", label: t("deckAdmin.files"), hint: t("deckAdmin.filesHint"), type: "custom", element: h("div", {}, picker, progress), read: () => [...(picker.files ?? [])] },
      { key: "version", label: t("deckAdmin.version"), hint: t("deckAdmin.versionHint"), type: "text", value: "" },
      { key: "notes", label: t("deckAdmin.notes"), type: "textarea", value: "" },
      { key: "channel", label: t("deckAdmin.channel"), hint: t("deckAdmin.publishHint"), type: "text", value: "stable" },
    ],
    submit: async (v) => {
      /** @type {File[]} */
      const files = v.files;
      const skipped = files.filter((f) => !RELEASE_FILE.test(f.name));
      const chosen = files.filter((f) => RELEASE_FILE.test(f.name));
      if (chosen.length === 0) throw new FormError(t("deckAdmin.noFiles"));
      const version = String(v.version).trim();
      if (version && !VERSION_RE.test(version)) throw new FormError(t("deckAdmin.badVersion"));
      const channel = String(v.channel).trim();
      if (channel && !CHANNEL_RE.test(channel)) throw new FormError(t("deckAdmin.badChannel"));
      /** @type {number[]} */
      const ids = [];
      for (const [i, f] of chosen.entries()) {
        progress.textContent = t("deckAdmin.uploading", { n: i + 1, total: chosen.length, name: f.name, size: bytesText(f.size) });
        ids.push(await uploadFile(f));
      }
      progress.textContent = t("deckAdmin.creating");
      /** @type {{ release: Release, published: string | null, pruned: string[] }} */
      const r = await api("POST", "/admin/deck/releases", { files: ids, ...(version ? { version } : {}), ...(String(v.notes).trim() ? { notes: String(v.notes).trim() } : {}), ...(channel ? { channel } : {}) });
      result = [
        r.published ? t("deckAdmin.published", { version: r.release.version, channel: r.published }) : t("deckAdmin.created", { version: r.release.version }),
        skipped.length ? t("deckAdmin.skipped", { names: skipped.map((f) => f.name).join(", ") }) : "",
        r.pruned.length ? t("deckAdmin.pruned", { versions: r.pruned.join(", ") }) : "",
      ]
        .filter(Boolean)
        .join(" ");
    },
  });
  return result;
}

/** @param {Record<string, unknown>} settings @returns {Promise<boolean>} */
function editSettings(settings) {
  return openForm({
    title: t("deckAdmin.settings"),
    fields: [
      { key: "minimum", label: t("deckAdmin.minimum"), hint: t("deckAdmin.minimumHint"), type: "text", value: String(settings['deck.minimumVersion'] ?? "") },
      { key: "channel", label: t("deckAdmin.channel"), hint: t("deckAdmin.followHint"), type: "text", value: String(settings['deck.channel'] ?? "stable"), required: true },
      { key: "keep", label: t("deckAdmin.keep"), hint: t("deckAdmin.keepHint"), type: "number", value: Number(settings['deck.keepReleases'] ?? 5) },
    ],
    submit: async (v) => {
      const minimum = String(v.minimum).trim();
      if (minimum && !VERSION_RE.test(minimum)) throw new FormError(t("deckAdmin.badVersion"));
      const channel = String(v.channel).trim();
      if (!CHANNEL_RE.test(channel)) throw new FormError(t("deckAdmin.badChannel"));
      if (typeof v.keep !== "number" || !Number.isInteger(v.keep) || v.keep < 1 || v.keep > 100) throw new FormError(t("deckAdmin.badKeep"));
      await api("PATCH", "/settings", { 'deck.minimumVersion': minimum || null, 'deck.channel': channel, 'deck.keepReleases': v.keep });
    },
  });
}
