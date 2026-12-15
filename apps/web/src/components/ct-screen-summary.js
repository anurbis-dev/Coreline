// The notes summary of a screening session (ADR-0066): /screen/:type/:id/:list/summary?date=YYYY-MM-DD. Each item of
// the list with its status now, its status changes during the session's day, and the notes made on it that day (the
// dailies notes and any other topic), to read, copy as text, or download. Nothing is sent by email.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { sessionDate, sessionRange } from "../lib/dailies.js";
import { h, render } from "../lib/dom.js";
import { links, NAMES_EVENT } from "../lib/links.js";
import { NOTE, notesOf } from "../lib/notes.js";
import { itemsOf, screenHref } from "../lib/playlists.js";
import { statusFieldOf } from "../lib/review-status.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { reachedStart, statusChanges, summaryFileName, summaryText } from "../lib/screen-summary.js";
import { icon } from "../ui/icons.js";
import { showError, showMessage } from "../ui/toast.js";

/**
 * @typedef {import("../lib/screen-summary.js").SummaryItem} SummaryItem
 * @typedef {{ type: string, id: number }} Ref
 */

/** Activity pages read per item, at most (each of 100 events). */
const MAX_PAGES = 5;
/** Items whose activity is read at the same time. */
const PARALLEL = 4;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class CtScreenSummary extends HTMLElement {
  /** @type {{ type?: string, id?: string, list?: string }} */
  params = {};
  token = 0;
  /** @type {{ title: string, items: SummaryItem[], refs: Ref[] } | null} */
  data = null;
  onNames = () => this.data && this.draw();

  connectedCallback() {
    links.addEventListener(NAMES_EVENT, this.onNames);
    void this.load();
  }

  disconnectedCallback() {
    this.token++;
    links.removeEventListener(NAMES_EVENT, this.onNames);
  }

  get date() {
    const d = new URLSearchParams(location.search).get("date");
    return d && DAY.test(d) ? d : sessionDate();
  }

  async load() {
    const token = ++this.token;
    const type = String(this.params.type ?? "");
    const id = Number(this.params.id);
    const listField = String(this.params.list ?? "");
    const date = this.date;
    render(this, this.toolbar(null), h("p", { class: "ct-muted ct-summary__state", role: "status" }, t("summary.loading")));
    try {
      const list = await api("GET", `/records/${encodeURIComponent(type)}/${id}`);
      const schema = await loadSchema(list.projectId ?? undefined);
      if (token !== this.token) return;
      links.setTypes(schema.entityTypes);
      const listType = entityType(schema, type);
      const listName = String((listType?.displayField ? list.fields?.[listType.displayField] : "") || `${listType?.label ?? type} ${id}`);
      const refs = itemsOf(list.fields?.[listField]);
      const { from, to } = sessionRange(date);
      const items = await this.readItems(schema, refs, from, to, token);
      if (token !== this.token) return;
      this.data = { title: t("summary.heading", { list: listName, date }), items, refs };
      this.listRef = { type, id, field: listField, name: listName, projectId: list.projectId ?? null };
      this.draw();
    } catch (e) {
      if (token !== this.token) return;
      render(
        this,
        this.toolbar(null),
        h("p", { class: "ct-form__error ct-summary__state", role: "alert" }, t(errorMessageKey(e)), " ", h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => void this.load() }, t("overview.retry"))),
      );
    }
  }

  /**
   * Each item's name, status, status changes and notes in the session's day.
   * @param {import("../lib/schema.js").Schema} schema
   * @param {Ref[]} refs
   * @param {string} from
   * @param {string} to
   * @param {number} token
   * @returns {Promise<SummaryItem[]>}
   */
  async readItems(schema, refs, from, to, token) {
    if (!refs.length) return [];
    const byType = new Map();
    for (const r of refs) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    /** @type {Map<string, any>} */
    const records = new Map();
    for (const [type, ids] of byType) {
      for (let i = 0; i < ids.length; i += 1000) {
        const page = await api("POST", "/query", { type, filter: { field: "id", op: "in", value: ids.slice(i, i + 1000) }, limit: 1000 });
        for (const r of page.records ?? []) records.set(`${type}:${r.id}`, r);
      }
    }
    // The notes on the items made that day: topics, oldest first.
    const notes = notesOf(schema);
    /** @type {Map<string, any[]>} */
    const notesBy = new Map();
    if (notes?.about) {
      const targets = notes.about.targets ?? [];
      const linkable = refs.filter((r) => targets.includes(r.type));
      for (let i = 0; i < linkable.length; i += 500) {
        /** @type {string | null} */
        let cursor = null;
        do {
          /** @type {{ records?: any[], nextCursor?: string | null }} */
          const page = await api("POST", "/query", {
            type: NOTE.type,
            filter: {
              and: [
                { field: notes.about.key, op: "in", value: linkable.slice(i, i + 500) },
                { field: NOTE.replyTo, op: "is_null" },
                { field: "created_at", op: "gte", value: from },
                { field: "created_at", op: "lt", value: to },
              ],
            },
            sort: [{ field: "created_at", dir: "asc" }],
            limit: 1000,
            ...(cursor ? { cursor } : {}),
          });
          for (const n of page.records ?? []) {
            const about = n.fields?.[notes.about.key];
            const key = about ? `${about.type}:${about.id}` : "";
            notesBy.set(key, [...(notesBy.get(key) ?? []), n]);
          }
          cursor = page.nextCursor ?? null;
        } while (cursor && token === this.token);
      }
    }
    // Status changes from each item's activity, read back to the day's start.
    /** @type {Map<string, any[]>} */
    const eventsBy = new Map();
    const queue = refs.filter((r) => statusFieldOf(entityType(schema, r.type)));
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        if (token !== this.token) return;
        /** @type {any[]} */
        const all = [];
        /** @type {number | null} */
        let before = null;
        for (let p = 0; p < MAX_PAGES; p++) {
          const q = new URLSearchParams({ type: r.type, id: String(r.id), limit: "100", ...(before ? { before: String(before) } : {}) });
          /** @type {{ events?: any[], nextBefore?: number | null }} */
          const page = await api("GET", `/activity?${q}`).catch(() => ({ events: [] }));
          const events = page.events ?? [];
          all.push(...events);
          before = page.nextBefore ?? null;
          if (!before || reachedStart(events, from)) break;
        }
        eventsBy.set(`${r.type}:${r.id}`, all);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));

    return refs.map((r) => {
      const key = `${r.type}:${r.id}`;
      const rec = records.get(key);
      const type = entityType(schema, r.type);
      const status = statusFieldOf(type);
      const choices = status ? choicesOf(schema, /** @type {any} */ (status)) : [];
      const label = (/** @type {unknown} */ v) => (v === null || v === undefined || v === "" ? "—" : (choices.find((c) => c.key === v)?.label ?? String(v)));
      const name = rec ? String((type?.displayField ? rec.fields?.[type.displayField] : "") || `#${r.id}`) : t("summary.hidden", { id: r.id });
      return {
        name,
        status: rec && status ? label(rec.fields?.[status.key]) : "",
        changes: status ? statusChanges(eventsBy.get(key) ?? [], status.key, from, to).map((c) => ({ ...c, from: label(c.from), to: label(c.to) })) : [],
        notes: (notesBy.get(key) ?? []).map((n) => ({
          author: notes?.author ? (links.name(n.fields?.[notes.author.key]) ?? "…") : "",
          subject: String(n.fields?.[NOTE.subject] ?? ""),
          body: String(n.fields?.[NOTE.body] ?? ""),
          at: String(n.createdAt ?? n.fields?.created_at ?? ""),
          id: n.id,
          projectId: n.projectId ?? null,
          authorRef: notes?.author ? (n.fields?.[notes.author.key] ?? null) : null,
        })),
      };
    });
  }

  /**
   * The bar: back to the screening, the date, copy and download.
   * @param {{ title: string } | null} data
   */
  toolbar(data) {
    const type = String(this.params.type ?? "");
    const id = Number(this.params.id);
    const back = h("a", { class: "ct-button ct-button--quiet", href: screenHref({ type, id }, String(this.params.list ?? "")) }, "← ", t("summary.back"));
    const date = /** @type {HTMLInputElement} */ (h("input", { type: "date", class: "ct-input ct-summary__date", value: this.date, "aria-label": t("summary.date") }));
    date.addEventListener("change", () => {
      if (!DAY.test(date.value)) return;
      const url = new URL(location.href);
      url.searchParams.set("date", date.value);
      history.replaceState(history.state, "", url.pathname + url.search);
      void this.load();
    });
    return h(
      "div",
      { class: "ct-toolbar" },
      h("div", { class: "ct-toolbar__left" }, back, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, data?.title ?? t("summary.title"))),
      h(
        "div",
        { class: "ct-toolbar__right" },
        date,
        h("button", { type: "button", class: "ct-button", disabled: !data, onclick: () => void this.copy() }, t("summary.copy")),
        h("button", { type: "button", class: "ct-button", disabled: !data, onclick: () => this.download() }, icon("download"), t("summary.download")),
      ),
    );
  }

  /** The summary as text, with the notes' authors as they are known now. */
  text() {
    if (!this.data) return "";
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
    const items = this.data.items.map((i) => ({ ...i, notes: i.notes.map((n) => ({ ...n, author: authorName(n) })) }));
    return summaryText(
      { title: this.data.title, items },
      {
        status: t("summary.status"),
        changed: (c) => t("summary.changed", { by: c.by, from: c.from, to: c.to }),
        noNotes: t("summary.noNotes"),
        time: (iso) => (Number.isNaN(Date.parse(iso)) ? "" : time.format(new Date(iso))),
      },
    );
  }

  async copy() {
    try {
      await navigator.clipboard.writeText(this.text());
      showMessage(t("summary.copied"));
    } catch {
      showError(t("summary.copyFailed"));
    }
  }

  download() {
    const blob = new Blob([this.text()], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = h("a", { href: url, download: summaryFileName(this.listRef?.name ?? "screening", this.date) });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  draw() {
    const data = this.data;
    if (!data) return;
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
    const when = (/** @type {string} */ iso) => (Number.isNaN(Date.parse(iso)) ? "" : time.format(new Date(iso)));
    render(
      this,
      this.toolbar(data),
      data.items.length
        ? h(
            "ol",
            { class: "ct-summary" },
            data.items.map((item, i) => {
              const ref = data.refs[i];
              const open = ref && this.listRef ? `${screenHref(this.listRef, this.listRef.field, ref)}` : null;
              return h(
                "li",
                { class: "ct-summary__item" },
                h(
                  "header",
                  { class: "ct-summary__head" },
                  open ? h("a", { href: open, class: "ct-summary__name" }, item.name) : h("span", { class: "ct-summary__name" }, item.name),
                  item.status ? h("span", { class: "ct-summary__status ct-muted" }, item.status) : null,
                ),
                item.changes.length
                  ? h(
                      "ul",
                      { class: "ct-summary__changes" },
                      item.changes.map((c) => h("li", {}, h("span", { class: "ct-num ct-muted" }, when(c.at)), " ", t("summary.changed", { by: c.by, from: c.from, to: c.to }))),
                    )
                  : null,
                item.notes.length
                  ? h(
                      "ul",
                      { class: "ct-summary__notes" },
                      item.notes.map((n) =>
                        h(
                          "li",
                          { class: "ct-summary__note" },
                          h("span", { class: "ct-summary__author" }, authorName(n)),
                          h("span", { class: "ct-num ct-muted" }, when(n.at)),
                          h("p", { class: "ct-summary__body" }, n.body.trim() || n.subject),
                        ),
                      ),
                    )
                  : h("p", { class: "ct-muted ct-summary__none" }, t("summary.noNotes")),
              );
            }),
          )
        : h("p", { class: "ct-muted ct-summary__state" }, t("summary.empty")),
    );
  }
}

/**
 * A note's author as known now (names arrive after the first draw).
 * @param {any} n
 */
function authorName(n) {
  return n.authorRef ? (links.name(n.authorRef) ?? "…") : n.author || "";
}
