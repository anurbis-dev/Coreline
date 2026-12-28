// The journal as the reader may see it (ADR-0068): /history. Every signed-in user: changes to the records they may
// see, with only the fields they may see, filtered by project, type, field, kind, days and "only my changes", in
// pages. Administrators keep their full audit view in Admin, Journal.

import { byLabel } from "../lib/automation.js";
import { locale, t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { hasHistory } from "./field-history.js";
import { emptyHistoryFilter, historyPath, readHistoryFilter, writeHistoryFilter } from "../lib/field-history.js";
import { changeRows, shorten } from "../lib/journal.js";
import { links, NAMES_EVENT } from "../lib/links.js";
import { recordHref } from "../lib/record-paths.js";
import { replaceAddress } from "../lib/router.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";

/**
 * @typedef {import("../lib/field-history.js").ActivityEvent} ActivityEvent
 * @typedef {import("../lib/field-history.js").HistoryFilter} HistoryFilter
 */

const PAGE = 50;
const OPS = ["create", "update", "delete", "restore", "purge"];
const NO_RETIRED = { entityTypes: [], fields: [] };

export class CtHistory extends HTMLElement {
  filter = emptyHistoryFilter();
  /** @type {ActivityEvent[]} */
  events = [];
  /** @type {number | null} */
  cursor = null;
  generation = 0;
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;
  /** @type {{ id: number, name: string }[]} */
  projects = [];
  list = h("ol", { class: "ct-list ct-journal" });
  status = h("p", { class: "ct-muted ct-journal__status", role: "status" });
  filters = h("div", { class: "ct-journal__filters" });
  more = h("button", { type: "button", class: "ct-button", hidden: true, onclick: () => void this.load(true) }, t("journal.loadMore"));
  onNames = () => this.draw();

  connectedCallback() {
    document.title = `${t("history.title")} · ${t("app.name")}`;
    this.filter = readHistoryFilter(location.search);
    render(
      this,
      h("div", { class: "ct-toolbar" }, h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("history.title")))),
      h("div", { class: "ct-history-page" }, h("p", { class: "ct-muted" }, t("history.intro")), this.filters, this.status, this.list, this.more),
    );
    links.addEventListener(NAMES_EVENT, this.onNames);
    Promise.all([loadSchema(), api("GET", "/me/projects").catch(() => ({ projects: [] }))]).then(
      ([schema, mine]) => {
        if (!this.isConnected) return;
        this.schema = schema;
        links.setTypes(schema.entityTypes);
        this.projects = (mine.projects ?? []).map((/** @type {any} */ p) => ({ id: Number(p.id), name: String(p.display || `#${p.id}`) }));
        this.drawFilters();
        void this.load(false);
      },
      (e) => (this.status.textContent = t(errorMessageKey(e))),
    );
  }

  disconnectedCallback() {
    this.generation++;
    links.removeEventListener(NAMES_EVENT, this.onNames);
  }

  /** @param {Partial<HistoryFilter>} patch */
  change(patch) {
    this.filter = { ...this.filter, ...patch };
    if (!this.filter.type) this.filter.field = "";
    replaceAddress(location.pathname + writeHistoryFilter(this.filter));
    this.drawFilters();
    void this.load(false);
  }

  drawFilters() {
    const schema = this.schema;
    if (!schema) return;
    const f = this.filter;
    /**
     * @param {string} label
     * @param {string} value
     * @param {{ value: string, label: string }[]} options
     * @param {(v: string) => void} on
     */
    const select = (label, value, options, on) =>
      h(
        "label",
        { class: "ct-journal__filter" },
        h("span", { class: "ct-label" }, label),
        h("select", { class: "ct-input", onchange: (/** @type {Event} */ e) => on(/** @type {HTMLSelectElement} */ (e.target).value) }, h("option", { value: "" }, t("journal.any")), options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label))),
      );
    /**
     * @param {string} label
     * @param {string} value
     * @param {(v: string) => void} on
     */
    const day = (label, value, on) =>
      h("label", { class: "ct-journal__filter" }, h("span", { class: "ct-label" }, label), h("input", { type: "date", class: "ct-input", value, onchange: (/** @type {Event} */ e) => on(/** @type {HTMLInputElement} */ (e.target).value) }));
    const type = f.type ? entityType(schema, f.type) : null;
    render(
      this.filters,
      select(t("journal.project"), f.project, this.projects.map((p) => ({ value: String(p.id), label: p.name })), (v) => this.change({ project: v })),
      select(t("journal.type"), f.type, [...schema.entityTypes].sort((a, b) => a.label.localeCompare(b.label)).map((x) => ({ value: x.key, label: x.label })), (v) => this.change({ type: v, field: "" })),
      type ? select(t("history.field"), f.field, type.fields.filter((x) => hasHistory(x)).map((x) => ({ value: x.key, label: x.label })), (v) => this.change({ field: v })) : null,
      select(t("journal.op"), f.op, OPS.map((o) => ({ value: o, label: t(`journal.op.${o}`) })), (v) => this.change({ op: v })),
      day(t("journal.from"), f.from, (v) => this.change({ from: v })),
      day(t("journal.to"), f.to, (v) => this.change({ to: v })),
      h(
        "label",
        { class: "ct-check ct-history__mine" },
        h("input", { type: "checkbox", checked: f.mine, onchange: (/** @type {Event} */ e) => this.change({ mine: /** @type {HTMLInputElement} */ (e.target).checked }) }),
        t("history.mine"),
      ),
    );
  }

  /** @param {boolean} append */
  async load(append) {
    const mine = append ? this.generation : ++this.generation;
    this.more.disabled = true;
    if (!append) {
      // A new filter: the old one's rows and its "Show older" go at once, so a failed load never mixes the two.
      this.status.textContent = t("app.loading");
      this.cursor = null;
      this.events = [];
      this.draw();
    }
    try {
      const page = await api("GET", historyPath(this.filter, { me: currentUser()?.id ?? null, before: append ? this.cursor : null, limit: PAGE }));
      if (mine !== this.generation) return;
      this.events = append ? [...this.events, ...(page.events ?? [])] : (page.events ?? []);
      this.cursor = page.nextBefore ?? null;
      this.status.textContent = this.events.length ? "" : t("history.empty");
      this.draw();
    } catch (e) {
      if (mine !== this.generation) return;
      this.status.textContent = t(errorMessageKey(e));
    } finally {
      if (mine === this.generation) this.more.disabled = false;
    }
  }

  draw() {
    const schema = this.schema;
    if (!schema) return;
    const when = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" });
    render(
      this.list,
      this.events.map((e) => {
        const type = entityType(schema, e.type);
        const name = e.display || `${type?.label ?? e.type} #${e.id}`;
        const rows = changeRows({ seq: e.seq, tx: e.tx, at: e.at, actor: e.actor, entityType: e.type, entityId: e.id, op: e.op, projectId: e.project, changes: e.changes }, schema, NO_RETIRED, {
          linkName: (ref) => links.name(ref),
        });
        const show = (/** @type {string} */ text) => (text === "" ? h("span", { class: "ct-muted", "aria-label": t("journal.emptyValue") }, "—") : h("span", { class: "ct-journal__value" }, shorten(text).text));
        return h(
          "li",
          { class: "ct-list__item ct-journal__event" },
          h(
            "div",
            { class: "ct-journal__head" },
            h("time", { class: "ct-journal__time", datetime: e.at }, when.format(new Date(e.at))),
            h("span", { class: "ct-journal__actor" }, byLabel(e.actor?.name ?? t("history.server"), e.automation)),
            h("span", { class: "ct-badge" }, t(`journal.op.${e.op}`)),
            e.op === "delete" || e.op === "purge" ? h("span", { class: "ct-journal__subject" }, `${type?.label ?? e.type} · ${name}`) : h("a", { class: "ct-journal__subject", href: recordHref(schema, { type: e.type, id: e.id }, e.project) }, `${type?.label ?? e.type} · ${name}`),
          ),
          rows.length
            ? h(
                "ul",
                { class: "ct-journal__changes" },
                rows.map((r) =>
                  h("li", {}, h("span", { class: "ct-journal__field" }, `${r.label}: `), r.pair ? [show(r.before), h("span", { class: "ct-muted", "aria-label": t("journal.changedTo") }, " → "), show(r.after)] : show(r.value)),
                ),
              )
            : null,
        );
      }),
    );
    this.more.hidden = this.cursor === null;
  }
}
