// The grid of records of any entity type on a realtime view (ADR-0026): /projects/:project/:type and /data/:type.
// Rows are drawn only around the viewport; below 40rem the same list is drawn as cards.

import { t } from "../i18n/index.js";
import { ApiError, api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { formatValue } from "../lib/format.js";
import { countConditions, nextSort, readGridState, viewFilter, writeGridState } from "../lib/grid-state.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { CHANGE_EVENT, LiveView } from "../lib/live-view.js";
import { STATE_EVENT, realtime } from "../lib/realtime.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { editFilter } from "./ct-filter-dialog.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/live-view.js").RecordData} RecordData
 */

const ROW_HEIGHT = 40;
const CARD_HEIGHT = 128;
/** Rows drawn above and below the viewport. */
const MARGIN = 10;
const PHONE = "(max-width: 40rem)";

/** Column widths by field type, in rem. @type {Record<string, number>} */
const WIDTHS = { checkbox: 4, number: 6, percent: 6, duration: 6, currency: 7, timecode: 8, date: 8, datetime: 11, status: 9, enum: 8, color: 6, longtext: 18, multi_entity: 12, tags: 10, multi_enum: 10, file: 4, image: 4 };
const EDITABLE = new Set(["status", "enum"]);
const HIDDEN_BY_DEFAULT = new Set(["longtext", "file", "image"]);

export class CtGrid extends HTMLElement {
  /** @type {{ project?: string, type?: string }} */
  params = {};
  /** @type {Schema | null} */
  schema = null;
  /** @type {EntityType | null} */
  type = null;
  /** @type {number | null} */
  projectId = null;
  /** @type {LiveView | null} */
  view = null;
  /** @type {(() => void) | null} */
  unsubscribe = null;
  state = readGridState(location.search);
  /** @type {Field[]} */
  columns = [];
  cards = false;
  /** While a cell editor is open, redraws wait so the editor is not replaced. */
  editing = false;
  frame = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  searchTimer = undefined;
  phone = matchMedia(PHONE);

  scroller = h("div", { class: "ct-grid__scroller" });
  headRow = h("div", { class: "ct-grid__row ct-grid__row--head", role: "row" });
  spacer = h("div", { class: "ct-grid__spacer" });
  rowsBox = h("div", { class: "ct-grid__rows", role: "rowgroup" });
  countEl = h("span", { class: "ct-grid__count ct-muted", "aria-live": "polite" });
  liveEl = h("span", { class: "ct-grid__live", role: "status" });
  messageEl = h("p", { class: "ct-grid__message", role: "alert" });
  /** @type {HTMLAnchorElement | null} */
  crumb = null;
  filterButton = h("button", { type: "button", class: "ct-button", onclick: () => void this.openFilter() });

  onChange = () => this.scheduleDraw();
  onLive = () => this.drawLive();
  onLayout = () => {
    this.cards = this.phone.matches;
    this.drawHead();
    this.scheduleDraw();
  };

  connectedCallback() {
    this.projectId = this.params.project ? Number(this.params.project) : null;
    render(this, h("p", { class: "ct-muted" }, t("app.loading")));
    loadSchema(this.projectId).then(
      (schema) => this.start(schema),
      (e) => render(this, h("p", { class: "ct-grid__message", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.searchTimer);
    links.removeEventListener(NAMES_EVENT, this.onChange);
    realtime.removeEventListener(STATE_EVENT, this.onLive);
    this.phone.removeEventListener("change", this.onLayout);
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    const type = entityType(schema, this.params.type ?? "");
    if (!type || (type.projectScoped && this.projectId === null) || type.enabled === false) {
      document.title = `${t("notFound.title")} · ${t("app.name")}`;
      render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notFound.title")), h("p", {}, h("a", { href: "/" }, t("notFound.back"))));
      return;
    }
    this.schema = schema;
    this.type = type;
    links.setTypes(schema.entityTypes);
    this.columns = this.chooseColumns();
    this.cards = this.phone.matches;
    document.title = `${type.labelPlural} · ${t("app.name")}`;

    const search = h("input", {
      class: "ct-input ct-grid__search",
      type: "search",
      placeholder: t("grid.search"),
      "aria-label": t("grid.search"),
      value: this.state.q,
      oninput: (e) => {
        const q = /** @type {HTMLInputElement} */ (e.target).value;
        clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => this.update({ ...this.state, q }), 300);
      },
    });
    const projectName = (this.crumb = this.projectId === null ? null : h("a", { class: "ct-grid__crumb", href: `/projects/${this.projectId}` }, links.name({ type: "project", id: this.projectId }) ?? t("grid.project")));
    render(
      this,
      h(
        "div",
        { class: "ct-grid__head" },
        h("div", { class: "ct-grid__titles" }, projectName, h("h1", { class: "ct-page-title", tabindex: "-1" }, type.labelPlural)),
        h("div", { class: "ct-grid__meta" }, this.countEl, this.liveEl),
      ),
      h(
        "div",
        { class: "ct-grid__toolbar" },
        search,
        this.filterButton,
        h("button", { type: "button", class: "ct-button", onclick: () => this.openColumns() }, t("grid.columns")),
      ),
      this.messageEl,
      this.scroller,
    );
    this.scroller.setAttribute("role", "grid");
    this.scroller.setAttribute("aria-label", type.labelPlural);
    render(this.scroller, this.headRow, this.spacer);
    render(this.spacer, this.rowsBox);
    this.scroller.addEventListener("scroll", this.onChange, { passive: true });
    links.addEventListener(NAMES_EVENT, this.onChange);
    realtime.addEventListener(STATE_EVENT, this.onLive);
    this.phone.addEventListener("change", this.onLayout);
    this.drawLive();
    this.drawHead();
    this.subscribe();
  }

  /** The columns: saved per type in this browser, else every field that fits a grid, display field first. */
  chooseColumns() {
    const type = /** @type {EntityType} */ (this.type);
    const usable = type.fields.filter((f) => !(f.key === "project" && this.projectId !== null));
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(`ct.columns.${type.key}`) ?? "null");
    } catch {
      saved = null;
    }
    if (Array.isArray(saved)) {
      const chosen = saved.map((k) => usable.find((f) => f.key === k)).filter((f) => f !== undefined);
      if (chosen.length) return chosen;
    }
    const display = usable.find((f) => f.key === type.displayField);
    const rest = usable.filter((f) => f !== display && !f.builtin && !HIDDEN_BY_DEFAULT.has(f.type));
    return display ? [display, ...rest] : rest;
  }

  /** (Re)subscribes the view for the current filter and sort. */
  subscribe() {
    const type = /** @type {EntityType} */ (this.type);
    this.unsubscribe?.();
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    const view = new LiveView(async (ids) => {
      const { records } = await api("POST", "/query", { type: type.key, filter: { field: "id", op: "in", value: ids }, limit: ids.length });
      const display = type.displayField;
      if (display) for (const r of records) if (r.fields[display]) links.remember(type.key, r.id, String(r.fields[display]));
      return records;
    });
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.scroller.scrollTop = 0;
    const filter = viewFilter(this.state, this.projectId);
    this.unsubscribe = realtime.subscribe(
      {
        type: type.key,
        ...(filter ? { filter } : {}),
        ...(this.state.sort.length ? { sort: this.state.sort } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      (msg) => view.apply(msg),
    );
    const n = countConditions(this.state.filter);
    this.filterButton.textContent = n ? t("grid.filterCount", { count: n }) : t("grid.filter");
    this.filterButton.classList.toggle("ct-button--active", n > 0);
    this.scheduleDraw();
  }

  /** @param {import("../lib/grid-state.js").GridState} state */
  update(state) {
    this.state = state;
    history.replaceState(null, "", location.pathname + writeGridState(state));
    this.subscribe();
    this.drawHead();
  }

  async openFilter() {
    if (!this.schema || !this.type) return;
    const filter = await editFilter({ schema: this.schema, type: this.type, filter: this.state.filter });
    if (filter !== undefined) this.update({ ...this.state, filter });
  }

  openColumns() {
    const type = /** @type {EntityType} */ (this.type);
    const chosen = new Set(this.columns.map((f) => f.key));
    const fields = type.fields.filter((f) => !(f.key === "project" && this.projectId !== null));
    const dialog = h(
      "dialog",
      { class: "ct-dialog", "aria-labelledby": "ct-columns-title" },
      h(
        "form",
        { method: "dialog", class: "ct-dialog__form" },
        h("h2", { class: "ct-dialog__title", id: "ct-columns-title" }, t("grid.columns")),
        h(
          "div",
          { class: "ct-dialog__body ct-grid__column-list" },
          fields.map((f) =>
            h(
              "label",
              { class: "ct-check" },
              h("input", {
                type: "checkbox",
                checked: chosen.has(f.key),
                onchange: (e) => {
                  if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(f.key);
                  else chosen.delete(f.key);
                },
              }),
              f.label,
            ),
          ),
        ),
        h(
          "div",
          { class: "ct-dialog__actions" },
          h("span", { class: "ct-dialog__spacer" }),
          h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel")),
          h(
            "button",
            {
              type: "submit",
              class: "ct-button ct-button--primary",
              onclick: () => {
                const keys = fields.filter((f) => chosen.has(f.key)).map((f) => f.key);
                try {
                  localStorage.setItem(`ct.columns.${type.key}`, JSON.stringify(keys));
                } catch {
                  // Private windows may refuse storage; the choice then lasts for this page only.
                }
                this.columns = keys.length ? fields.filter((f) => chosen.has(f.key)) : this.chooseColumns();
                this.drawHead();
                this.scheduleDraw();
              },
            },
            t("grid.apply"),
          ),
        ),
      ),
    );
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  drawLive() {
    const state = realtime.state;
    this.liveEl.textContent = t(state === "live" ? "grid.live" : state === "connecting" ? "grid.connecting" : "grid.offline");
    this.liveEl.dataset.state = state;
  }

  drawHead() {
    const template = this.columns.map((f) => `${f.key === this.type?.displayField ? 14 : WIDTHS[f.type] ?? 10}rem`).join(" ");
    this.scroller.style.setProperty("--ct-grid-columns", template);
    this.scroller.classList.toggle("ct-grid__scroller--cards", this.cards);
    if (this.cards) {
      this.headRow.hidden = true;
      return;
    }
    this.headRow.hidden = false;
    const sort = this.state.sort[0];
    render(
      this.headRow,
      this.columns.map((f) => {
        const dir = sort?.field === f.key ? sort.dir : null;
        return h(
          "div",
          { class: "ct-grid__cell", role: "columnheader", "aria-sort": dir === "asc" ? "ascending" : dir === "desc" ? "descending" : null },
          h(
            "button",
            {
              type: "button",
              class: "ct-grid__sort",
              title: f.description || null,
              onclick: () => this.update({ ...this.state, sort: nextSort(this.state.sort, f.key) }),
            },
            f.label,
            dir ? h("span", { "aria-hidden": "true" }, dir === "asc" ? " ↑" : " ↓") : null,
          ),
        );
      }),
    );
  }

  scheduleDraw() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  draw() {
    const view = this.view;
    if (!view || !this.type || this.editing) return;
    // The server's message is English and for diagnosis; the person sees a translated one.
    if (view.error) console.warn(`view refused: ${view.error}`);
    this.messageEl.textContent = view.error ? t("grid.viewError") : this.messageEl.dataset.saveError ?? "";
    if (this.crumb && this.projectId !== null) this.crumb.textContent = links.name({ type: "project", id: this.projectId }) ?? t("grid.project");
    this.countEl.textContent = view.ready ? t("grid.count", { count: view.ids.length }) : t("app.loading");
    const height = this.cards ? CARD_HEIGHT : ROW_HEIGHT;
    const head = this.cards ? 0 : this.headRow.offsetHeight;
    const top = Math.max(0, this.scroller.scrollTop - head);
    const first = Math.max(0, Math.floor(top / height) - MARGIN);
    const last = Math.min(view.ids.length, Math.ceil((top + this.scroller.clientHeight) / height) + MARGIN);
    this.spacer.style.height = `${view.ids.length * height}px`;
    this.rowsBox.style.transform = `translateY(${first * height}px)`;
    if (view.ready && view.ids.length === 0) {
      render(this.rowsBox, h("p", { class: "ct-grid__empty ct-muted" }, t("grid.empty")));
      return;
    }
    const rows = [];
    for (let i = first; i < last; i++) {
      const id = /** @type {number} */ (view.ids[i]);
      const record = view.records.get(id);
      rows.push(this.cards ? this.drawCard(id, record, i) : this.drawRow(id, record, i));
    }
    render(this.rowsBox, rows);
    // Prefetch one page beyond what is drawn so scrolling rarely shows placeholders.
    void view.ensure(first, last + 100).catch((e) => (this.messageEl.textContent = t(errorMessageKey(e))));
  }

  /**
   * @param {number} id
   * @param {RecordData | undefined} record
   * @param {number} index
   */
  drawRow(id, record, index) {
    return h(
      "div",
      { class: "ct-grid__row", role: "row", "aria-rowindex": index + 2, "data-id": id },
      this.columns.map((f) => h("div", { class: `ct-grid__cell ct-grid__cell--${f.type}`, role: "gridcell" }, record ? this.drawValue(f, record) : h("span", { class: "ct-grid__placeholder" }))),
    );
  }

  /**
   * @param {number} id
   * @param {RecordData | undefined} record
   * @param {number} index
   */
  drawCard(id, record, index) {
    const type = /** @type {EntityType} */ (this.type);
    if (!record) return h("div", { class: "ct-grid__card", role: "row", "aria-rowindex": index + 1 }, h("span", { class: "ct-grid__placeholder" }));
    const title = this.columns.find((f) => f.key === type.displayField) ?? this.columns[0];
    const statuses = this.columns.filter((f) => f !== title && f.type === "status");
    const others = this.columns.filter((f) => f !== title && f.type !== "status").slice(0, 3);
    return h(
      "div",
      { class: "ct-grid__card", role: "row", "aria-rowindex": index + 1, "data-id": id },
      h("div", { class: "ct-grid__card-top", role: "gridcell" }, h("span", { class: "ct-grid__card-title" }, title ? this.text(title, record) || `#${id}` : `#${id}`), statuses.map((f) => this.drawValue(f, record))),
      h(
        "dl",
        { class: "ct-grid__card-fields", role: "gridcell" },
        others.map((f) => h("div", { class: "ct-grid__card-field" }, h("dt", {}, f.label), h("dd", {}, this.text(f, record) || "—"))),
      ),
    );
  }

  /**
   * @param {Field} field
   * @param {RecordData} record
   */
  text(field, record) {
    const schema = /** @type {Schema} */ (this.schema);
    return formatValue(field, record.fields[field.key], {
      choices: EDITABLE.has(field.type) || field.type === "multi_enum" ? choicesOf(schema, field) : undefined,
      linkName: (ref) => links.name(ref),
    });
  }

  /**
   * @param {Field} field
   * @param {RecordData} record
   * @returns {Node | string}
   */
  drawValue(field, record) {
    const value = record.fields[field.key];
    if (EDITABLE.has(field.type)) {
      const choice = choicesOf(/** @type {Schema} */ (this.schema), field).find((c) => c.key === value);
      const chip = h(
        "button",
        { type: "button", class: "ct-chip", title: t("grid.change", { field: field.label }), onclick: () => this.editChoice(field, record, chip) },
        h("span", { class: "ct-chip__dot", "aria-hidden": "true" }),
        value ? choice?.label ?? String(value) : "—",
      );
      if (choice?.color) chip.style.setProperty("--ct-chip-color", choice.color);
      return chip;
    }
    if (field.type === "color" && typeof value === "string") {
      const swatch = h("span", { class: "ct-swatch", "aria-hidden": "true" });
      swatch.style.background = value;
      return h("span", {}, swatch, value);
    }
    if (field.type === "url" && typeof value === "string" && /^https?:\/\//i.test(value)) {
      return h("a", { href: value, target: "_blank", rel: "noopener noreferrer" }, value);
    }
    return this.text(field, record);
  }

  /**
   * Swaps a status or choice chip for a select; a change is saved with the record's version.
   * @param {Field} field
   * @param {RecordData} record
   * @param {HTMLElement} chip
   */
  editChoice(field, record, chip) {
    const choices = choicesOf(/** @type {Schema} */ (this.schema), field).filter((c) => !c.hidden || c.key === record.fields[field.key]);
    const finish = () => {
      if (!this.editing) return;
      this.editing = false;
      this.scheduleDraw();
    };
    const select = h(
      "select",
      {
        class: "ct-input ct-grid__editor",
        "aria-label": field.label,
        onchange: () => {
          this.editing = false;
          void this.save(record, field.key, select.value || null);
        },
        onblur: finish,
        onkeydown: (e) => {
          if (/** @type {KeyboardEvent} */ (e).key === "Escape") finish();
        },
      },
      field.required ? null : h("option", { value: "" }, "—"),
      choices.map((c) => h("option", { value: c.key, selected: c.key === record.fields[field.key] }, c.label ?? c.key)),
    );
    // Deltas keep arriving while the select is open; they are drawn once it closes.
    this.editing = true;
    cancelAnimationFrame(this.frame);
    chip.replaceWith(select);
    select.focus();
  }

  /**
   * @param {RecordData} record
   * @param {string} field
   * @param {unknown} value
   */
  async save(record, field, value) {
    const type = /** @type {EntityType} */ (this.type);
    try {
      const { records } = await api("POST", "/batch", { ops: [{ op: "update", type: type.key, id: record.id, version: record.version, fields: { [field]: value } }] });
      if (records?.[0]) this.view?.put(records[0]);
      delete this.messageEl.dataset.saveError;
    } catch (e) {
      this.messageEl.dataset.saveError = e instanceof ApiError && e.status === 409 ? t("grid.conflict") : e instanceof ApiError && e.status === 403 ? t("grid.forbidden") : t(errorMessageKey(e));
    }
    this.scheduleDraw();
  }
}
