// A project's notes (ADR-0027): topics newest first with their status, live; "New note"; a status filter
// that shows open, in progress and done by default. /projects/:project/notes

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText, openForm } from "../lib/form.js";
import { formatValue } from "../lib/format.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT } from "../lib/live-view.js";
import { DEFAULT_SHOWN, NEW_STATUS, NOTE, notesOf, topicsFilter } from "../lib/notes.js";
import { navigate, scrollKeeper } from "../lib/router.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { views } from "../lib/views.js";
import { noteLinks } from "../lib/note-cards.js";
import { MEDIA_EVENT, NoteMedia, attachments, cardThumb, linkChips } from "./note-card.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").Choice} Choice
 * @typedef {NonNullable<ReturnType<typeof notesOf>>} Notes
 */

/** How many topics the list loads; the backlog of one studio stays well below it. */
const LIMIT = 500;

/**
 * A status chip, colored by the status list.
 * @param {Choice[]} statuses
 * @param {unknown} value
 */
export function statusChip(statuses, value) {
  const choice = statuses.find((s) => s.key === value);
  const chip = h("span", { class: "ct-chip ct-chip--static" }, h("span", { class: "ct-chip__dot", "aria-hidden": "true" }), choice?.label ?? String(value ?? "—"));
  if (choice?.color) chip.style.setProperty("--ct-chip-color", choice.color);
  return chip;
}

/**
 * Who wrote a note and when, for lists and threads.
 * @param {{ createdAt?: string, fields: Record<string, any> }} note
 */
export function byline(note) {
  const author = note.fields[NOTE.author];
  const who = author ? links.name(author) ?? "…" : t("notes.unknownAuthor");
  const when = note.createdAt ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(note.createdAt)) : "";
  return `${who} · ${when}`;
}

export class CtNotes extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};
  /** @type {Notes | null} */
  notes = null;
  /** @type {import("../lib/live-view.js").LiveView | null} */
  view = null;
  /** @type {(() => void) | null} */
  unsubscribe = null;
  shown = new Set(DEFAULT_SHOWN);
  list = h("ul", { class: "ct-notes__list", "aria-live": "polite" });
  /** Back, Forward and reload give the list its scroll position back (ADR-0057). @type {ReturnType<typeof scrollKeeper> | null} */
  keeper = null;
  filters = h("div", { class: "ct-notes__filters", role: "group" });
  message = h("p", { class: "ct-form__error", role: "alert" });
  count = h("span", { class: "ct-count ct-num" }, "…");
  /** Thumbnails of linked records and attachments' addresses, kept while the page is open. */
  media = new NoteMedia();
  /** @type {Schema | null} */
  schema = null;
  frame = 0;
  onChange = () => {
    cancelAnimationFrame(this.frame);
    // Frames do not run in a background tab; a note changed there still shows when the tab comes back.
    if (document.hidden) setTimeout(() => this.isConnected && this.draw(), 100);
    else this.frame = requestAnimationFrame(() => this.draw());
  };

  get projectId() {
    return Number(this.params.project);
  }

  connectedCallback() {
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    loadSchema(this.projectId).then(
      (schema) => this.start(schema),
      (e) => render(this, h("p", { class: "ct-page__loading ct-form__error", role: "alert" }, errorText(e))),
    );
  }

  disconnectedCallback() {
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    this.unsubscribe?.();
    this.unsubscribe = null;
    links.removeEventListener(NAMES_EVENT, this.onChange);
    this.media.removeEventListener(MEDIA_EVENT, this.onChange);
    this.media.disconnect();
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    links.setTypes(schema.entityTypes);
    this.schema = schema;
    this.notes = notesOf(schema);
    const title = h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("notes.title"));
    document.title = `${t("notes.title")} · ${t("app.name")}`;
    if (!this.notes) {
      render(this, h("div", { class: "ct-toolbar" }, h("div", { class: "ct-toolbar__left" }, title)), h("div", { class: "ct-notes__body" }, h("p", {}, t("notes.unavailable"))));
      return;
    }
    // The header of every wide page: title and count, then the page's own controls (plan A1).
    render(
      this,
      h(
        "div",
        { class: "ct-toolbar ct-notes__bar" },
        h("div", { class: "ct-toolbar__left" }, title, this.count, this.filters),
        h("div", { class: "ct-toolbar__right" }, h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => void this.newNote() }, t("notes.new"))),
      ),
      h("div", { class: "ct-notes__body" }, this.message, this.list),
    );
    this.keeper = scrollKeeper(/** @type {HTMLElement} */ (this.querySelector(".ct-notes__body")));
    links.addEventListener(NAMES_EVENT, this.onChange);
    this.media.addEventListener(MEDIA_EVENT, this.onChange);
    this.drawFilters();
    this.subscribe();
  }

  drawFilters() {
    const notes = /** @type {Notes} */ (this.notes);
    render(
      this.filters,
      notes.statuses
        .filter((s) => !s.hidden)
        .map((s) =>
          h(
            "button",
            {
              type: "button",
              class: `ct-toggle-chip${this.shown.has(s.key) ? " ct-toggle-chip--on" : ""}`,
              "aria-pressed": this.shown.has(s.key) ? "true" : "false",
              onclick: () => {
                if (this.shown.has(s.key)) this.shown.delete(s.key);
                else this.shown.add(s.key);
                this.keeper?.cancel();
                this.drawFilters();
                this.subscribe();
              },
            },
            s.label ?? s.key,
          ),
        ),
    );
  }

  subscribe() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    if (this.shown.size === 0) {
      this.view = null;
      this.count.textContent = "0";
      render(this.list, h("li", { class: "ct-muted ct-notes__empty" }, t("notes.empty")));
      return;
    }
    const { view, release } = views.open(
      { type: NOTE.type, filter: topicsFilter(this.projectId, [...this.shown]), sort: [{ field: "created_at", dir: "desc" }] },
      { fetchRecords: async (ids) => (await api("POST", "/query", { type: NOTE.type, filter: { field: "id", op: "in", value: ids }, limit: ids.length })).records },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.unsubscribe = release;
    this.onChange();
  }

  draw() {
    const view = this.view;
    const notes = this.notes;
    if (!notes) return;
    if (!view) return;
    this.message.textContent = view.error ? t("grid.viewError") : "";
    this.count.textContent = view.ready ? String(view.ids.length) : "…";
    if (!view.ready) return render(this.list, h("li", { class: "ct-muted" }, t("app.loading")));
    if (view.ids.length === 0) return render(this.list, h("li", { class: "ct-muted ct-notes__empty" }, t("notes.empty")));
    void view.ensure(0, LIMIT).catch((e) => (this.message.textContent = errorText(e)));
    const body = notes.type.fields.find((f) => f.key === NOTE.body);
    const schema = /** @type {Schema} */ (this.schema);
    const shown = view.ids.slice(0, LIMIT).map((id) => {
      const note = view.records.get(id);
      return { id, note, l: note ? noteLinks(notes.type.fields, note.fields) : null };
    });
    this.media.wantThumbs(shown.flatMap((x) => (x.l ? [x.l] : [])));
    // The pictures waiting to come into view belong to this draw; the previous draw's are let go.
    this.media.forgetSeen();
    render(
      this.list,
      shown.map(({ id, note, l }) => {
        if (!note || !l) return h("li", { class: "ct-notes__item" }, h("span", { class: "ct-grid__placeholder" }));
        const href = `/projects/${this.projectId}/notes/${id}`;
        // A card (ADR-0067): the subject opens the note (the whole card is its target); the links inside open what they name.
        return h(
          "li",
          { class: "ct-notes__item ct-note-card" },
          cardThumb(schema, this.media, l, this.projectId),
          h(
            "div",
            { class: "ct-note-card__main" },
            h(
              "span",
              { class: "ct-notes__top" },
              h("a", { class: "ct-notes__subject ct-note-card__open", href }, String(note.fields[NOTE.subject] || t("notes.noSubject"))),
              statusChip(notes.statuses, note.fields[NOTE.status]),
            ),
            h("span", { class: "ct-notes__preview" }, body ? formatValue(body, note.fields[NOTE.body]) : ""),
            linkChips(schema, l, this.projectId),
            attachments(this.media, { type: NOTE.type, id }, l),
            h("span", { class: "ct-notes__byline ct-muted" }, byline(/** @type {any} */ (note))),
          ),
        );
      }),
    );
    // Notes differ in height and a placeholder is shorter than its note: the position waits until every note is drawn.
    if (view.ids.slice(0, LIMIT).every((id) => view.records.has(id))) this.keeper?.restore(true);
  }

  async newNote() {
    const notes = /** @type {Notes} */ (this.notes);
    const about = await aboutOptions(notes, this.projectId);
    let created = 0;
    const ok = await openForm({
      title: t("notes.new"),
      submitLabel: t("notes.create"),
      fields: [
        { key: "subject", label: t("notes.subject"), type: "text", required: true },
        { key: "body", label: t("notes.body"), type: "textarea", required: true },
        ...(about.length > 1 ? [/** @type {import("../lib/form.js").FormField} */ ({ key: "about", label: t("notes.about"), hint: t("notes.aboutHint"), type: "select", options: about })] : []),
      ],
      submit: async (v) => {
        const m = /^([a-z0-9_]+):(\d+)$/.exec(v.about ?? "");
        // A project that switched the author field off does not take it (ADR-0031).
        const author = notes.author ? (currentUser()?.person ?? null) : null;
        const { records } = await api("POST", "/batch", {
          ops: [
            {
              op: "create",
              type: NOTE.type,
              fields: {
                project: { type: "project", id: this.projectId },
                [NOTE.subject]: v.subject.trim(),
                [NOTE.body]: v.body,
                [NOTE.status]: NEW_STATUS,
                ...(author ? { [NOTE.author]: author } : {}),
                ...(m ? { [NOTE.about]: { type: m[1], id: Number(m[2]) } } : {}),
              },
            },
          ],
          // Where a "today" default counts the date (ADR-0030).
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        created = records[0].id;
      },
    });
    if (ok && created) navigate(`/projects/${this.projectId}/notes/${created}`);
  }
}

/**
 * Records of this project a note can be about, as "type:id" options, grouped by type in the labels.
 * @param {Notes} notes
 * @param {number} projectId
 */
async function aboutOptions(notes, projectId) {
  const targets = notes.about?.targets ?? [];
  const schema = await loadSchema(projectId);
  const lists = await Promise.all(
    targets.map(async (type) => {
      const def = schema.entityTypes.find((x) => x.key === type);
      if (!def || def.enabled === false) return [];
      const display = def.displayField;
      try {
        const { records } = await api("POST", "/query", {
          type,
          filter: { field: "project", op: "is", value: { type: "project", id: projectId } },
          limit: 200,
          ...(display ? { sort: [{ field: display, dir: "asc" }] } : {}),
        });
        return records.map((/** @type {{ id: number, fields: Record<string, any> }} */ r) => ({ value: `${type}:${r.id}`, label: `${def.label}: ${(display && r.fields[display]) || `#${r.id}`}` }));
      } catch {
        return [];
      }
    }),
  );
  return [{ value: "", label: t("notes.aboutNothing") }, ...lists.flat()];
}
