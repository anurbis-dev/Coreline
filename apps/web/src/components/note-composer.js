// The note composer (ADR-0067, plan A5): the text with @mentions (a mention adds the person to To), links to several
// records (each goes into the note field that takes it), people fields (To, Cc), and attachments: chosen, dropped or
// pasted (a pasted screenshot becomes a file), uploaded at once through the resumable uploads.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, formRow } from "../lib/form.js";
import { assignLinks, composerFields, insertMention, linkTypes, mentionAt, pastedName, targetsOf } from "../lib/note-composer.js";
import { fileSize } from "../lib/note-cards.js";
import { NOTE } from "../lib/notes.js";
import { uploadFile } from "../lib/thumbnails.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {Ref & { name: string }} Named
 * @typedef {import("../lib/note-composer.js").CField} CField
 * @typedef {{ file: File, progress: number, id: number | null, error: string | null, done: Promise<void> }} Upload
 */

/** Typing pauses this long before a search runs. */
const SEARCH_MS = 200;
let ids = 0;

/**
 * A search box with a list of matches under it: records of `types` by their names (`/api/search`).
 * @param {{ label: string, placeholder: string, types: string[], projectId: number | null, pick: (r: Named) => void }} o
 */
function picker(o) {
  const id = `ct-composer-${++ids}`;
  const input = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-composer__search", id, type: "search", placeholder: o.placeholder, autocomplete: "off", role: "combobox", "aria-expanded": "false", "aria-controls": `${id}-list` }));
  const list = h("ul", { class: "ct-composer__menu", id: `${id}-list`, role: "listbox", hidden: true });
  /** @type {Named[]} */
  let found = [];
  let active = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let token = 0;
  /** What the list shows besides matches (docs/ui-states.md): searching, nothing found, or a failed search. */
  /** @type {"idle" | "searching" | "none" | "failed"} */
  let state = "idle";
  /** Enter pressed before the matches arrived: the first one is taken when they do. */
  let pickFirst = false;
  const close = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
  };
  const draw = () => {
    const note =
      state === "searching"
        ? h("li", { class: "ct-composer__note ct-muted", role: "status" }, t("composer.searching"))
        : state === "none"
          ? h("li", { class: "ct-composer__note ct-muted", role: "status" }, t("composer.noMatches"))
          : state === "failed"
            ? h(
                "li",
                { class: "ct-composer__note ct-form__error", role: "alert" },
                t("composer.searchFailed"),
                " ",
                h("button", { type: "button", class: "ct-button ct-button--quiet", onmousedown: (/** @type {Event} */ e) => (e.preventDefault(), search()) }, t("overview.retry")),
              )
            : null;
    render(
      list,
      note,
      found.map((r, i) =>
        h(
          "li",
          {
            role: "option",
            class: `ct-composer__option${i === active ? " ct-composer__option--active" : ""}`,
            "aria-selected": String(i === active),
            onmousedown: (/** @type {Event} */ e) => {
              e.preventDefault();
              choose(i);
            },
          },
          r.name,
        ),
      ),
    );
    list.hidden = found.length === 0 && state === "idle";
    input.setAttribute("aria-expanded", String(!list.hidden));
  };
  const choose = (/** @type {number} */ i) => {
    const r = found[i];
    if (!r) return;
    o.pick(r);
    input.value = "";
    found = [];
    state = "idle";
    close();
  };
  const search = async () => {
    const q = input.value.trim();
    const mine = ++token;
    state = "searching";
    draw();
    try {
      const res = await searchRecords(q, o.types, o.projectId);
      if (mine !== token) return;
      found = res;
      active = 0;
      state = res.length ? "idle" : "none";
    } catch {
      if (mine !== token) return;
      found = [];
      state = "failed";
    }
    draw();
    if (pickFirst && found.length) choose(0);
    pickFirst = false;
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    pickFirst = false;
    if (!input.value.trim()) {
      token++;
      found = [];
      state = "idle";
      return close();
    }
    timer = setTimeout(() => void search(), SEARCH_MS);
  });
  input.addEventListener("keydown", (e) => {
    // Enter never sends the note from a search box: it picks a match (the first one, once they arrive).
    if (e.key === "Enter") {
      e.preventDefault();
      if (found.length && !list.hidden) choose(active);
      else if (input.value.trim()) pickFirst = true;
      return;
    }
    if (list.hidden) return;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && found.length) {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length;
      draw();
    } else if (e.key === "Escape") {
      // Closes the list, not the dialog around the composer.
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
  return { element: h("div", { class: "ct-composer__picker" }, h("label", { class: "ct-visually-hidden", for: id }, o.label), input, list), input };
}

/**
 * Records whose names match, of the given types.
 * @param {string} q
 * @param {string[]} types
 * @param {number | null} projectId
 * @returns {Promise<Named[]>}
 */
async function searchRecords(q, types, projectId) {
  if (!types.length) return [];
  const params = new URLSearchParams({ q, types: types.join(","), limit: "8" });
  if (projectId) params.set("project", String(projectId));
  const { results } = await api("GET", `/search?${params}`);
  /** @type {Named[]} */
  const out = [];
  for (const group of results ?? []) for (const r of group.records ?? []) out.push({ type: group.type, id: r.id, name: types.length > 1 ? `${group.label}: ${r.display}` : String(r.display) });
  return out;
}

export class NoteComposer {
  /**
   * `label` lays the composer out as rows of the form it is in (P18): the text under that label, About, To and Cc
   * as labelled rows, lined up with the form's other rows. Without it the composer is a block of its own (a reply).
   * @param {{ fields: CField[], projectId: number | null, reply?: boolean, links?: Named[], label?: string }} o
   */
  constructor(o) {
    this.projectId = o.projectId;
    this.reply = Boolean(o.reply);
    const c = composerFields(o.fields);
    this.linkFields = this.reply ? [] : c.links;
    this.peopleFields = c.people;
    this.fileFields = c.files;
    /** Whether the note needs text (its body field is required): attachments alone are not a note then. */
    this.needsText = o.fields.some((f) => f.key === NOTE.body && /** @type {{ required?: boolean }} */ (f).required === true);
    /** @type {Named[]} */
    this.links = [...(o.links ?? [])];
    /** @type {Map<string, Named[]>} people chosen per field */
    this.people = new Map(this.peopleFields.map((f) => [f.key, []]));
    /** @type {Upload[]} */
    this.uploads = [];
    this.body = /** @type {HTMLTextAreaElement} */ (h("textarea", { class: "ct-input ct-form__textarea ct-composer__body", placeholder: t(this.fileFields.length ? (this.reply ? "composer.replyPlaceholder" : "composer.placeholder") : this.reply ? "composer.replyPlaceholderNoFiles" : "composer.placeholderNoFiles"), "aria-label": t("notes.body") }));
    this.mentionList = h("ul", { class: "ct-composer__menu ct-composer__mentions", role: "listbox", hidden: true });
    /** @type {{ start: number, found: Named[], active: number } | null} */
    this.mention = null;
    this.mentionToken = 0;
    this.linkChips = h("span", { class: "ct-composer__chips" });
    /** @type {Map<string, HTMLElement>} */
    this.peopleChips = new Map(this.peopleFields.map((f) => [f.key, h("span", { class: "ct-composer__chips" })]));
    this.fileList = h("ul", { class: "ct-composer__files" });
    this.fileInput = /** @type {HTMLInputElement} */ (h("input", { type: "file", multiple: this.fileFields.length > 1, hidden: true }));
    this.fileInput.addEventListener("change", () => {
      for (const f of [...(this.fileInput.files ?? [])]) this.attach(f);
      this.fileInput.value = "";
    });
    this.status = h("p", { class: "ct-form__hint ct-muted", role: "status", "aria-live": "polite" });

    this.body.addEventListener("input", () => this.onType());
    this.body.addEventListener("keydown", (e) => this.onKey(e));
    this.body.addEventListener("blur", () => setTimeout(() => this.closeMention(), 150));
    // A pasted picture (a screenshot) becomes an attachment; pasted text stays text.
    this.body.addEventListener("paste", (e) => {
      if (!this.fileFields.length) return;
      const items = [...(e.clipboardData?.items ?? [])];
      // Spreadsheets and pages put a picture of the copied text next to the text: then the text is what is pasted.
      if (items.some((i) => i.kind === "string" && (i.type === "text/plain" || i.type === "text/html"))) return;
      const files = items.filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter((f) => f !== null);
      if (!files.length) return;
      e.preventDefault();
      for (const f of files) this.attach(new File([f], pastedName(new Date(), f.type), { type: f.type }));
    });

    const inForm = o.label !== undefined;
    /** A labelled row: a form row inside a form, the composer's own row otherwise. */
    const row = (/** @type {string} */ label, /** @type {import("../lib/dom.js").Child[]} */ controls) =>
      inForm ? formRow(label, h("div", { class: "ct-composer__row" }, controls)) : h("div", { class: "ct-composer__row" }, h("span", { class: "ct-composer__label" }, label), controls);
    const rows = [];
    if (this.linkFields.length) {
      const p = picker({ label: t("composer.addLink"), placeholder: t("composer.addLink"), types: linkTypes(this.linkFields), projectId: this.projectId, pick: (r) => this.addLink(r) });
      rows.push(row(t("composer.links"), [this.linkChips, p.element]));
    }
    for (const f of this.peopleFields) {
      const p = picker({ label: f.label, placeholder: t("composer.addPerson"), types: targetsOf(f), projectId: null, pick: (r) => this.addPerson(f.key, r) });
      rows.push(row(f.label, [this.peopleChips.get(f.key), p.element]));
    }
    const attachBtn = this.fileFields.length
      ? h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => this.fileInput.click() }, icon("plus"), t("composer.attach"))
      : null;
    const text = h("div", { class: "ct-composer__text" }, this.body, this.mentionList);
    const attachRow = h("div", { class: "ct-composer__row" }, attachBtn, this.fileList, this.fileInput);
    const attachHint = h("p", { class: "ct-form__hint ct-muted" }, t("composer.attachHint"));
    this.element = h(
      "div",
      { class: inForm ? "ct-form__rows ct-composer" : "ct-composer" },
      inForm ? formRow(/** @type {string} */ (o.label), text) : text,
      rows,
      // In a form the attachments sit in the control column, under the rows' controls.
      this.fileFields.length ? (inForm ? h("div", { class: "ct-form__field ct-form__field--check" }, attachRow, attachHint) : [attachRow, attachHint]) : null,
      this.status,
    );
    // Files dropped anywhere on the composer are attached.
    this.element.addEventListener("dragover", (e) => {
      if ([...(e.dataTransfer?.types ?? [])].includes("Files") && this.fileFields.length) e.preventDefault();
    });
    this.element.addEventListener("drop", (e) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length || !this.fileFields.length) return;
      e.preventDefault();
      for (const f of files) this.attach(f);
    });
    this.drawLinks();
    this.drawPeople();
  }

  focus() {
    this.body.focus();
  }

  // --- Links and people ---

  /** @param {Named} r */
  addLink(r) {
    if (this.links.some((x) => x.type === r.type && x.id === r.id)) return;
    const next = [...this.links, r];
    if (assignLinks(this.linkFields, next).left.length) {
      this.status.textContent = t("composer.linkNoRoom", { name: r.name });
      return;
    }
    this.status.textContent = "";
    this.links = next;
    this.drawLinks();
  }

  drawLinks() {
    render(
      this.linkChips,
      this.links.map((r, i) =>
        h(
          "span",
          { class: "ct-chip ct-chip--static ct-composer__chip" },
          r.name,
          h(
            "button",
            {
              type: "button",
              class: "ct-composer__remove",
              "aria-label": t("composer.remove", { name: r.name }),
              onclick: () => {
                this.links.splice(i, 1);
                this.drawLinks();
              },
            },
            icon("x", { size: 12 }),
          ),
        ),
      ),
    );
  }

  /**
   * @param {string} key the people field
   * @param {Named} r
   */
  addPerson(key, r) {
    const list = this.people.get(key);
    if (!list || list.some((x) => x.type === r.type && x.id === r.id)) return;
    list.push(r);
    this.drawPeople();
  }

  drawPeople() {
    for (const [key, list] of this.people) {
      const el = this.peopleChips.get(key);
      if (!el) continue;
      render(
        el,
        list.map((r, i) =>
          h(
            "span",
            { class: "ct-chip ct-chip--static ct-composer__chip" },
            r.name,
            h(
              "button",
              {
                type: "button",
                class: "ct-composer__remove",
                "aria-label": t("composer.remove", { name: r.name }),
                onclick: () => {
                  list.splice(i, 1);
                  this.drawPeople();
                },
              },
              icon("x", { size: 12 }),
            ),
          ),
        ),
      );
    }
  }

  // --- @mentions ---

  onType() {
    const field = this.peopleFields[0];
    const at = field ? mentionAt(this.body.value, this.body.selectionStart ?? 0) : null;
    if (!at || !field) return this.closeMention();
    const mine = ++this.mentionToken;
    const types = targetsOf(field);
    void searchRecords(at.query || "", types, null)
      .catch(() => {
        // A failed search says so in the status line; the mention can still be typed by hand.
        if (mine === this.mentionToken) this.status.textContent = t("composer.searchFailed");
        return [];
      })
      .then((found) => {
        if (mine !== this.mentionToken) return;
        // An empty query lists nobody: the search needs a word.
        this.mention = { start: at.start, found, active: 0 };
        this.drawMention();
      });
  }

  drawMention() {
    const m = this.mention;
    if (!m || !m.found.length) {
      this.mentionList.hidden = true;
      return;
    }
    render(
      this.mentionList,
      m.found.map((r, i) =>
        h(
          "li",
          {
            role: "option",
            class: `ct-composer__option${i === m.active ? " ct-composer__option--active" : ""}`,
            "aria-selected": String(i === m.active),
            onmousedown: (/** @type {Event} */ e) => {
              e.preventDefault();
              this.pickMention(i);
            },
          },
          r.name,
        ),
      ),
    );
    this.mentionList.hidden = false;
  }

  closeMention() {
    this.mentionToken++;
    this.mention = null;
    this.mentionList.hidden = true;
  }

  /** @param {KeyboardEvent} e */
  onKey(e) {
    const m = this.mention;
    if (!m || this.mentionList.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      m.active = (m.active + (e.key === "ArrowDown" ? 1 : -1) + m.found.length) % m.found.length;
      this.drawMention();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      this.pickMention(m.active);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      this.closeMention();
    }
  }

  /**
   * Puts "@Name" in the text and the person in the first people field (To).
   * @param {number} i
   */
  pickMention(i) {
    const m = this.mention;
    const r = m?.found[i];
    const field = this.peopleFields[0];
    if (!m || !r || !field) return;
    const { text, caret } = insertMention(this.body.value, m.start, this.body.selectionStart ?? this.body.value.length, r.name);
    this.body.value = text;
    this.body.setSelectionRange(caret, caret);
    this.addPerson(field.key, r);
    this.closeMention();
  }

  // --- Attachments ---

  /**
   * Starts uploading a file as an attachment, when a file field is free.
   * @param {File} file
   */
  attach(file) {
    if (this.uploads.length >= this.fileFields.length) {
      this.status.textContent = t("composer.tooManyFiles", { count: this.fileFields.length });
      return;
    }
    // A picture field takes pictures only.
    if (this.fileFields[this.uploads.length]?.type === "image" && !file.type.startsWith("image/")) {
      this.status.textContent = t("composer.picturesOnly", { name: file.name });
      return;
    }
    this.status.textContent = "";
    /** @type {Upload} */
    const u = { file, progress: 0, id: null, error: null, done: Promise.resolve() };
    u.done = uploadFile(file, (p) => {
      u.progress = p;
      this.drawFiles();
    }).then(
      (id) => {
        u.id = id;
        this.drawFiles();
      },
      (e) => {
        u.error = t(errorMessageKey(e));
        this.drawFiles();
      },
    );
    this.uploads.push(u);
    this.drawFiles();
  }

  drawFiles() {
    render(
      this.fileList,
      this.uploads.map((u, i) =>
        h(
          "li",
          { class: `ct-composer__file${u.error ? " ct-composer__file--failed" : ""}` },
          h("span", { class: "ct-composer__file-name" }, u.file.name),
          h("span", { class: "ct-muted ct-num" }, u.error ? u.error : u.id ? fileSize(u.file.size) : t("composer.uploading", { percent: Math.round(u.progress * 100) })),
          h(
            "button",
            {
              type: "button",
              class: "ct-composer__remove",
              "aria-label": t("composer.remove", { name: u.file.name }),
              onclick: () => {
                this.uploads.splice(i, 1);
                this.drawFiles();
              },
            },
            icon("x", { size: 12 }),
          ),
        ),
      ),
    );
  }

  // --- Reading ---

  /**
   * The note's text and fields, once every attachment is uploaded. Throws a FormError (shown by the form) for an empty
   * text, a failed upload, or a link no field takes.
   * @returns {Promise<{ body: string, fields: Record<string, unknown> }>}
   */
  async read() {
    const body = this.body.value.trim();
    if (!body && (this.needsText || !this.uploads.length)) throw new FormError(t(this.needsText ? "composer.needText" : "composer.empty"));
    try {
      // Every upload, including one added while waiting: none is left out of the note.
      for (let pending = this.uploads.filter((u) => u.id === null && !u.error); pending.length; pending = this.uploads.filter((u) => u.id === null && !u.error)) {
        this.status.textContent = t("composer.waitingUploads");
        await Promise.all(pending.map((u) => u.done));
      }
      const failed = this.uploads.find((u) => u.error);
      if (failed) throw new FormError(t("composer.uploadFailed", { name: failed.file.name }));
      const { values, left } = assignLinks(this.linkFields, this.links);
      if (left.length) throw new FormError(t("composer.linkNoRoom", { name: this.links.find((l) => l.type === left[0]?.type && l.id === left[0]?.id)?.name ?? "" }));
      /** @type {Record<string, unknown>} */
      const fields = { ...values };
      for (const [key, list] of this.people) if (list.length) fields[key] = list.map((r) => ({ type: r.type, id: r.id }));
      this.uploads.forEach((u, i) => {
        const f = this.fileFields[i];
        if (f && u.id !== null) fields[f.key] = { id: u.id };
      });
      return { body, fields };
    } finally {
      this.status.textContent = "";
    }
  }

  /** Empties the composer after a note was sent. */
  clear() {
    this.body.value = "";
    this.links = [];
    for (const list of this.people.values()) list.length = 0;
    this.uploads = [];
    this.drawLinks();
    this.drawPeople();
    this.drawFiles();
    this.closeMention();
    this.status.textContent = "";
  }
}
