// Import into any entity type (ADR-0063): a CSV or EDL file, or cells pasted from a spreadsheet, its columns mapped to fields, a check that runs the whole
// import on the server and writes nothing, then the import as one transaction with Undo.
// /projects/:project/:type/import and /data/:type/import; `importPath` gives the address for a grid's toolbar.

import { parseCsv } from "/shared/csv.ts";
import { edlRows, parseEdl } from "/shared/edl.ts";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { formatValue } from "../lib/format.js";
import { autoMap, csvTable, defaultMatch, importableFields, isEdl, clipboardText, looksLikeHeader, MAX_ROWS, pastedCells, pastedTable, samples } from "../lib/import-map.js";
import { links } from "../lib/links.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { hideToast, showUndo } from "../ui/toast.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/import-map.js").Table} Table
 * @typedef {{ row: number, op: "create" | "update" | "unchanged", id?: number, changes: Record<string, [unknown, unknown]> }} ImportRow
 * @typedef {{ creates: number, updates: number, unchanged: number, errors: { row: number, column?: number, message: string }[], errorsTotal?: number, rows: ImportRow[], tx?: number }} ImportResult
 */

/** Problems listed at once; the count says how many there are. */
const MAX_ERRORS_SHOWN = 200;

/**
 * The import page's address for a type, in a project or studio-wide.
 * @param {string} type
 * @param {number | null} [project]
 */
export function importPath(type, project = null) {
  return project === null ? `/data/${type}/import` : `/projects/${project}/${type}/import`;
}

export class CtImport extends HTMLElement {
  /** @type {{ project?: string, type?: string }} */
  params = {};
  /** @type {Schema | null} */
  schema = null;
  /** @type {EntityType | null} */
  type = null;
  /** @type {{ name: string, text: string } | null} */
  file = null;
  /** Cells pasted from a spreadsheet instead of a file, and whether their first row is a header. @type {{ text: string, header: boolean, rev: number } | null} */
  pasted = null;
  /** Counts pastes, so a check is never taken for a different paste of the same size. */
  pasteRev = 0;
  /** @type {Table | null} */
  table = null;
  /** @type {(string | null)[]} */
  columns = [];
  match = "";
  edl = { fps: 24, startFrame: 1001, handles: 0 };
  /** The check's answer, for exactly the mapping it was made with. @type {{ key: string, result: ImportResult } | null} */
  checked = null;
  /** "checking" or "importing" while the server works. @type {"" | "checking" | "importing"} */
  busy = "";
  /** @type {ImportResult | null} */
  done = null;
  /** Transactions being undone or undone: the page's Undo and the toast's are one. @type {Set<number>} */
  undoing = new Set();
  body = h("div", { class: "ct-import__body" });
  message = h("p", { class: "ct-form__error", role: "alert" });
  note = h("p", { class: "ct-import__note", role: "status" });
  /** Kept across draws, so typing in it never loses the focus. */
  pasteBox = h("textarea", {
    class: "ct-input ct-import__paste",
    rows: "3",
    spellcheck: "false",
    "aria-label": t("import.pasteLabel"),
    placeholder: t("import.pastePlaceholder"),
    oninput: () => this.pasteEdited(),
    onpaste: /** @type {EventListener} */ ((/** @type {ClipboardEvent} */ e) => this.pasteInto(e)),
  });
  /** Set once the page shows the import form; a type that cannot be imported here never takes a paste. */
  ready = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  pasteTimer = undefined;
  /** Ctrl+V anywhere on the page, outside a field, pastes the cells as if into the box. */
  onPagePaste = (/** @type {ClipboardEvent} */ e) => {
    const target = /** @type {HTMLElement | null} */ (e.target instanceof HTMLElement ? e.target : null);
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    this.pasteInto(e);
  };

  get projectId() {
    return this.params.project ? Number(this.params.project) : null;
  }

  connectedCallback() {
    document.addEventListener("paste", this.onPagePaste);
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    loadSchema(this.projectId).then(
      (schema) => this.start(schema),
      (e) => render(this, h("p", { class: "ct-page__loading ct-form__error", role: "alert" }, errorText(e))),
    );
  }

  disconnectedCallback() {
    document.removeEventListener("paste", this.onPagePaste);
    clearTimeout(this.pasteTimer);
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    this.schema = schema;
    links.setTypes(schema.entityTypes);
    this.type = entityType(schema, this.params.type ?? "") ?? null;
    const title = this.type ? t("import.title", { type: this.type.labelPlural }) : t("import.titlePlain");
    document.title = `${title} · ${t("app.name")}`;
    const back = this.type ? (this.projectId === null ? `/data/${this.type.key}` : `/projects/${this.projectId}/${this.type.key}`) : "/";
    render(
      this,
      h(
        "div",
        { class: "ct-toolbar" },
        h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, title)),
        h("div", { class: "ct-toolbar__right" }, h("a", { class: "ct-button", href: back }, t("import.back"))),
      ),
      this.body,
    );
    if (!this.type) {
      render(this.body, h("p", {}, t("import.unknownType")));
      return;
    }
    if (this.type.enabled === false) {
      render(this.body, h("p", {}, t("import.switchedOff")));
      return;
    }
    if (this.type.projectScoped && this.projectId === null) {
      render(this.body, h("p", {}, t("import.needsProject")));
      return;
    }
    this.ready = true;
    this.draw();
  }

  /** The mapping and options as sent, so a check is used only for what it checked. */
  key() {
    return JSON.stringify([this.file?.name, this.file?.text.length, this.pasted?.rev, this.pasted?.header, this.edl, this.columns, this.match]);
  }

  /** Reads the chosen file or the pasted cells again (an EDL's options change its table, a header switch the rows). */
  readFile() {
    if (this.pasted) {
      try {
        this.table = pastedTable(pastedCells(this.pasted.text), this.pasted.header);
        this.message.textContent = "";
      } catch (e) {
        this.table = null;
        this.message.textContent = t("import.unreadablePaste", { details: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    const file = /** @type {{ name: string, text: string }} */ (this.file);
    try {
      if (isEdl(file.name)) {
        const table = edlRows(parseEdl(file.text), this.edl);
        this.table = { header: [...table.columns], rows: table.rows };
      } else this.table = csvTable(parseCsv(file.text));
      this.message.textContent = "";
    } catch (e) {
      this.table = null;
      this.message.textContent = t("import.unreadable", { details: e instanceof Error ? e.message : String(e) });
    }
  }

  /** @param {File} f */
  async choose(f) {
    this.done = null;
    this.checked = null;
    try {
      this.file = { name: f.name, text: await f.text() };
      this.pasted = null;
      this.pasteBox.value = "";
    } catch (e) {
      this.file = null;
      this.message.textContent = errorText(e);
      this.draw();
      return;
    }
    this.readFile();
    this.mapColumns();
    this.draw();
  }

  /**
   * Cells pasted (into the box or onto the page): they replace a chosen file, the header is guessed from the field
   * names, the columns are mapped as for a file.
   * @param {string} text
   */
  usePaste(text) {
    const type = /** @type {EntityType} */ (this.type);
    clearTimeout(this.pasteTimer);
    if (!this.ready || this.busy) return;
    if (!text.trim()) {
      // An emptied box takes back its cells; blanks typed beside a chosen file change nothing.
      if (!this.pasted) return;
      this.pasted = null;
      this.table = null;
      this.done = null;
      this.checked = null;
      this.message.textContent = "";
      this.draw();
      return;
    }
    this.done = null;
    this.checked = null;
    this.note.textContent = "";
    this.file = null;
    let header = false;
    try {
      header = looksLikeHeader(pastedCells(text), type);
    } catch {
      // readFile says why the text cannot be read.
    }
    this.pasted = { text, header, rev: ++this.pasteRev };
    this.readFile();
    this.mapColumns();
    this.draw();
  }

  /**
   * A paste into the box or onto the page: read at once, the exact values of a copy from Coreline's grid preferred.
   * @param {ClipboardEvent} e
   */
  pasteInto(e) {
    if (!this.ready || this.busy) return;
    const data = e.clipboardData;
    const text = clipboardText(data?.getData("text/plain") ?? "", data?.getData("text/html") ?? "");
    if (!text.trim()) return;
    e.preventDefault();
    this.pasteBox.value = text;
    this.usePaste(text);
  }

  /** Typing in the box (or a drop into it) reads the cells once the typing pauses; a paste reads them at once. */
  pasteEdited() {
    clearTimeout(this.pasteTimer);
    if (this.busy) return;
    this.pasteTimer = setTimeout(() => {
      if (this.isConnected && this.pasteBox.value !== (this.pasted?.text ?? "")) this.usePaste(this.pasteBox.value);
    }, 400);
  }

  /** @param {boolean} header */
  setHeader(header) {
    if (!this.pasted) return;
    this.pasted = { ...this.pasted, header };
    this.done = null;
    this.checked = null;
    this.readFile();
    this.mapColumns();
    this.draw();
  }

  /** Columns found by their header names; a table without a header maps nothing, the person picks the fields. */
  mapColumns() {
    const type = /** @type {EntityType} */ (this.type);
    if (!this.table) return;
    const named = !this.pasted || this.pasted.header;
    this.columns = named ? autoMap(this.table.header, type, !!this.file && isEdl(this.file.name)) : this.table.header.map(() => null);
    this.match = defaultMatch(this.columns, type);
  }

  draw() {
    const type = /** @type {EntityType} */ (this.type);
    // The box moves with every draw (render replaces the children): its focus and caret are put back after.
    const box = this.pasteBox;
    const focused = document.activeElement === box;
    const caret = { start: box.selectionStart, end: box.selectionEnd };
    box.disabled = !!this.busy;
    this.drawBody(type);
    if (focused && !box.disabled) {
      box.focus({ preventScroll: true });
      box.setSelectionRange(caret.start, caret.end);
    }
  }

  /** @param {EntityType} type */
  drawBody(type) {
    const fileInput = h("input", {
      type: "file",
      class: "ct-import__file",
      accept: ".csv,.tsv,.txt,.edl,text/csv,text/plain",
      "aria-label": t("import.chooseFile"),
      onchange: (/** @type {Event} */ e) => {
        const f = /** @type {HTMLInputElement} */ (e.target).files?.[0];
        if (f) void this.choose(f);
      },
    });
    render(
      this.body,
      h(
        "section",
        { class: "ct-import__section" },
        h("h2", { class: "ct-import__heading" }, t("import.sourceHeading")),
        h("p", { class: "ct-muted" }, t("import.fileHint", { type: type.labelPlural })),
        h("label", { class: "ct-button ct-import__choose" }, t(this.file ? "import.otherFile" : "import.chooseFile"), fileInput),
        this.file ? h("p", { class: "ct-import__file-name" }, this.file.name, this.table ? ` · ${t("import.rowCount", { count: this.table.rows.length })}` : "") : null,
        this.file && isEdl(this.file.name) ? this.edlOptions() : null,
        h("p", { class: "ct-import__or ct-muted" }, t("import.pasteHint")),
        this.pasteBox,
        this.pasted && this.table ? this.pastedInfo() : null,
        this.message,
        this.note,
      ),
      this.table ? this.mapping() : null,
      this.table ? this.actions() : null,
      // A check is shown only for exactly what it checked: a changed mapping or file makes it a new question.
      this.done ? this.doneView() : this.checked?.key === this.key() ? this.resultView(this.checked.result) : null,
    );
  }

  pastedInfo() {
    const table = /** @type {Table} */ (this.table);
    const pasted = /** @type {{ text: string, header: boolean, rev: number }} */ (this.pasted);
    return h(
      "div",
      { class: "ct-import__pasted" },
      h("span", { class: "ct-import__file-name" }, t("import.pastedRows", { count: table.rows.length })),
      h(
        "label",
        { class: "ct-import__header-switch" },
        h("input", {
          type: "checkbox",
          checked: pasted.header,
          disabled: !!this.busy,
          onchange: (/** @type {Event} */ e) => this.setHeader(/** @type {HTMLInputElement} */ (e.target).checked),
        }),
        t("import.firstRowHeader"),
      ),
    );
  }

  edlOptions() {
    /**
     * @param {"fps" | "startFrame" | "handles"} key
     * @param {number} min
     */
    const number = (key, min) =>
      h(
        "div",
        { class: "ct-form__field" },
        h("label", { class: "ct-label", for: `ct-import-${key}` }, t(`import.edl.${key}`)),
        h("input", {
          id: `ct-import-${key}`,
          class: "ct-input ct-num",
          type: "number",
          min: String(min),
          step: key === "fps" ? "any" : "1",
          value: String(this.edl[key]),
          onchange: (/** @type {Event} */ e) => {
            const input = /** @type {HTMLInputElement} */ (e.target);
            const v = input.value.trim() === "" ? NaN : Number(input.value);
            // A value the table cannot use goes back to the one in use, so the field never shows what is not applied.
            if (!(v >= min) || (key === "fps" && v <= 0) || (key !== "fps" && !Number.isInteger(v))) {
              input.value = String(this.edl[key]);
              return;
            }
            this.edl = { ...this.edl, [key]: v };
            this.readFile();
            this.checked = null;
            this.done = null;
            this.draw();
          },
        }),
      );
    return h("div", { class: "ct-import__edl" }, number("fps", 1), number("startFrame", 0), number("handles", 0));
  }

  mapping() {
    const type = /** @type {EntityType} */ (this.type);
    const table = /** @type {Table} */ (this.table);
    const fields = importableFields(type);
    const changed = () => {
      this.checked = null;
      this.done = null;
      this.draw();
    };
    const rows = table.header.map((name, i) =>
      h(
        "li",
        { class: "ct-import__map-row" },
        h("div", { class: "ct-import__map-source" }, h("span", { class: "ct-import__map-name" }, name || t("import.columnN", { n: i + 1 })), h("span", { class: "ct-muted ct-import__map-samples" }, samples(table, i).join(" · ") || "—")),
        h(
          "select",
          {
            class: "ct-input",
            "aria-label": t("import.fieldFor", { column: name || String(i + 1) }),
            onchange: (/** @type {Event} */ e) => {
              const v = /** @type {HTMLSelectElement} */ (e.target).value;
              // A field goes to one column: taking it here frees it elsewhere.
              this.columns = this.columns.map((c, j) => (j === i ? v || null : c === v ? null : c));
              if (this.match && !this.columns.includes(this.match)) this.match = "";
              changed();
            },
          },
          h("option", { value: "" }, t("import.skip")),
          fields.map((f) => h("option", { value: f.key, selected: this.columns[i] === f.key }, f.label)),
        ),
      ),
    );
    const mapped = fields.filter((f) => this.columns.includes(f.key));
    return h(
      "section",
      { class: "ct-import__section" },
      h("h2", { class: "ct-import__heading" }, t("import.mapHeading")),
      h("ul", { class: "ct-import__map" }, rows),
      h(
        "div",
        { class: "ct-form__field ct-import__match" },
        h("label", { class: "ct-label", for: "ct-import-match" }, t("import.match")),
        h(
          "select",
          {
            id: "ct-import-match",
            class: "ct-input",
            onchange: (/** @type {Event} */ e) => {
              this.match = /** @type {HTMLSelectElement} */ (e.target).value;
              changed();
            },
          },
          h("option", { value: "" }, t("import.matchNone")),
          mapped.map((f) => h("option", { value: f.key, selected: this.match === f.key }, f.label)),
        ),
        h("p", { class: "ct-form__hint ct-muted" }, t(this.match ? "import.matchHint" : "import.matchNoneHint")),
      ),
    );
  }

  actions() {
    const table = /** @type {Table} */ (this.table);
    const none = !this.columns.some(Boolean);
    const tooMany = table.rows.length > MAX_ROWS;
    const ready = this.checked?.key === this.key() && !this.checked.result.errors.length && this.checked.result.creates + this.checked.result.updates > 0;
    const status = this.busy ? h("div", { class: "ct-import__busy", role: "status" }, h("span", { class: "ct-thumbnail__bar ct-thumbnail__bar--unknown ct-import__bar", "aria-hidden": "true" }, h("span", { class: "ct-thumbnail__fill" })), t(this.busy === "checking" ? "import.checking" : "import.importing", { count: table.rows.length })) : null;
    return h(
      "section",
      { class: "ct-import__section ct-import__actions" },
      none ? h("p", { class: "ct-muted" }, t("import.nothingMapped")) : null,
      tooMany ? h("p", { class: "ct-form__error" }, t("import.tooMany", { max: MAX_ROWS })) : null,
      h("div", { class: "ct-import__buttons" }, h("button", { type: "button", class: "ct-button", disabled: none || tooMany || !!this.busy, onclick: () => void this.send(true) }, t("import.check")), h("button", { type: "button", class: "ct-button ct-button--primary", disabled: !ready || !!this.busy, onclick: () => void this.send(false) }, t("import.run"))),
      !ready && !this.busy && !none && !tooMany ? h("p", { class: "ct-form__hint ct-muted" }, t(this.checked?.key === this.key() && this.checked.result.errors.length ? "import.fixFirst" : this.checked?.key === this.key() ? "import.nothingToDo" : "import.checkFirst")) : null,
      status,
    );
  }

  /** @param {boolean} dryRun */
  async send(dryRun) {
    const type = /** @type {EntityType} */ (this.type);
    const table = /** @type {Table} */ (this.table);
    const key = this.key();
    this.busy = dryRun ? "checking" : "importing";
    this.message.textContent = "";
    this.note.textContent = "";
    this.draw();
    try {
      /** @type {ImportResult} */
      const result = await api("POST", "/import", {
        type: type.key,
        ...(this.projectId !== null ? { project: this.projectId } : {}),
        columns: this.columns,
        rows: table.rows,
        ...(this.match ? { match: this.match } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      if (!this.isConnected) return;
      if (dryRun || result.errors.length || result.tx === undefined) this.checked = key === this.key() ? { key, result } : null;
      else {
        this.done = result;
        this.checked = null;
        const tx = result.tx;
        showUndo(t("import.doneToast", { count: result.creates + result.updates }), () => this.undo(tx));
      }
    } catch (e) {
      this.message.textContent = errorText(e);
      // An import that failed on the way back may have been written: check again before importing again.
      if (!dryRun) this.checked = null;
    } finally {
      this.busy = "";
      if (this.isConnected) this.draw();
    }
  }

  /** @param {number} tx */
  async undo(tx) {
    if (this.undoing.has(tx)) return;
    this.undoing.add(tx);
    try {
      await api("POST", "/undo", { tx });
    } catch (e) {
      this.undoing.delete(tx);
      throw e;
    }
    // The toast's Undo and the page's are the same transaction: once undone, neither is offered again.
    hideToast();
    if (!this.isConnected) return;
    this.done = null;
    this.note.textContent = t("import.undone");
    this.draw();
  }

  /** @param {ImportResult} result */
  resultView(result) {
    const table = /** @type {Table} */ (this.table);
    const summary = h("p", { class: "ct-import__summary", role: "status" }, t("import.summary", { creates: result.creates, updates: result.updates, unchanged: result.unchanged }));
    const errors = result.errors.length
      ? h(
          "div",
          { class: "ct-import__errors" },
          h("p", { class: "ct-form__error", role: "alert" }, t("import.errorCount", { count: result.errorsTotal ?? result.errors.length })),
          h(
            "ul",
            { class: "ct-import__list" },
            result.errors.slice(0, MAX_ERRORS_SHOWN).map((e) =>
              h(
                "li",
                {},
                h("span", { class: "ct-import__where ct-num" }, e.column !== undefined ? t("import.rowColumn", { row: e.row, column: table.header[e.column - 1] || String(e.column) }) : t("import.rowN", { row: e.row })),
                " ",
                e.message,
              ),
            ),
          ),
          result.errors.length > MAX_ERRORS_SHOWN ? h("p", { class: "ct-muted" }, t("import.firstProblems", { count: MAX_ERRORS_SHOWN })) : null,
        )
      : null;
    const changes = result.rows.filter((r) => r.op !== "unchanged");
    const total = result.creates + result.updates + result.unchanged;
    return h(
      "section",
      { class: "ct-import__section" },
      h("h2", { class: "ct-import__heading" }, t(result.errors.length ? "import.resultHeadingErrors" : "import.resultHeading")),
      summary,
      h("p", { class: "ct-form__hint ct-muted" }, t(this.pasted && !this.pasted.header ? "import.rowsCountedNoHeader" : "import.rowsCounted")),
      errors,
      changes.length ? h("ul", { class: "ct-import__list ct-import__changes" }, changes.map((r) => this.changeItem(r))) : null,
      result.rows.length < total ? h("p", { class: "ct-muted" }, t("import.firstRows", { count: result.rows.length })) : null,
    );
  }

  /** @param {ImportRow} r */
  changeItem(r) {
    const type = /** @type {EntityType} */ (this.type);
    const schema = /** @type {Schema} */ (this.schema);
    /**
     * @param {string} key
     * @param {unknown} v
     */
    const show = (key, v) => {
      const f = type.fields.find((x) => x.key === key);
      if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return "—";
      return f ? formatValue(f, v, { choices: choicesOf(schema, f), linkName: (ref) => links.name(ref) ?? `#${ref.id}` }) : String(v);
    };
    const label = (/** @type {string} */ key) => type.fields.find((x) => x.key === key)?.label ?? key;
    return h(
      "li",
      { class: "ct-import__change" },
      h("span", { class: `ct-import__op ct-import__op--${r.op}` }, t(`import.op.${r.op}`)),
      h("span", { class: "ct-import__where ct-num" }, t("import.rowN", { row: r.row })),
      h(
        "span",
        { class: "ct-import__fields" },
        Object.entries(r.changes).map(([k, [before, after]]) => h("span", { class: "ct-import__field" }, h("b", {}, label(k)), ": ", r.op === "update" ? `${show(k, before)} → ${show(k, after)}` : show(k, after))),
      ),
    );
  }

  doneView() {
    const done = /** @type {ImportResult} */ (this.done);
    const type = /** @type {EntityType} */ (this.type);
    const grid = this.projectId === null ? `/data/${type.key}` : `/projects/${this.projectId}/${type.key}`;
    const tx = /** @type {number} */ (done.tx);
    return h(
      "section",
      { class: "ct-import__section" },
      h("h2", { class: "ct-import__heading" }, t("import.doneHeading")),
      h("p", { role: "status" }, t("import.summaryDone", { creates: done.creates, updates: done.updates, unchanged: done.unchanged })),
      h(
        "div",
        { class: "ct-import__buttons" },
        h("a", { class: "ct-button ct-button--primary", href: grid }, t("import.open", { type: type.labelPlural })),
        h(
          "button",
          {
            type: "button",
            class: "ct-button",
            onclick: async (/** @type {Event} */ e) => {
              const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
              b.disabled = true;
              b.textContent = t("import.undoing");
              try {
                await this.undo(tx);
              } catch (err) {
                b.disabled = false;
                b.textContent = t("undo.action");
                this.message.textContent = errorText(err);
              }
            },
          },
          t("undo.action"),
        ),
      ),
    );
  }
}
