// The Trash (ADR-0076, ADR-0077): /trash studio-wide, /projects/:project/trash for one project, and a section of
// Administration. Records moved to the Trash directly, newest first, as the reader may see them, each with what went
// along; filtered by type and project; selected with checkboxes; restored with Undo. Not a live view: it loads on
// open, after its own actions, and with Refresh.

import { t } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { links, NAMES_EVENT } from "../lib/links.js";
import { recordHref } from "../lib/record-paths.js";
import { replaceAddress } from "../lib/router.js";
import { entityType, loadSchema } from "../lib/schema.js";
import {
  entryKey,
  MAX_BULK,
  purgeItems,
  readTrashFilter,
  restoreGroups,
  restoredText,
  restoreSelection,
  trashPath,
  undoAll,
  writeTrashFilter,
} from "../lib/trash.js";
import { confirmAction, FormError } from "../lib/form.js";
import { currentUser } from "../lib/session.js";
import { fieldText } from "../ui/fields.js";
import { icon } from "../ui/icons.js";
import { showMessage, showUndo } from "../ui/toast.js";
import { trashErrorText } from "./entity/trash-actions.js";

/**
 * @typedef {import("../lib/trash.js").TrashEntry} TrashEntry
 * @typedef {import("../lib/trash.js").TrashFilter} TrashFilter
 * @typedef {import("../lib/trash.js").RestoreResult} RestoreResult
 */

/** A wait shorter than this shows no "Loading…" (docs/ui-states.md rule 9). */
const QUIET_MS = 300;

export class CtTrash extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};
  /** Shown inside Administration: no page title of its own. */
  embedded = false;
  /** @type {number | null} */
  projectId = null;
  /** @type {TrashFilter} */
  filter = { type: "", project: "" };
  /** @type {TrashEntry[]} */
  entries = [];
  /** @type {string | null} */
  cursor = null;
  /** Entry keys. */
  selected = new Set();
  /** @type {string | null} the last checkbox clicked without Shift, for a Shift range */
  anchor = null;
  /** "loading": the first page of this filter is on its way; "ready": `entries` is its answer; "failed": it failed. */
  state = /** @type {"loading" | "ready" | "failed"} */ ("loading");
  /** The last load's error key, shown with Retry. @type {string | null} */
  error = null;
  /** "Loading…" is drawn only once a wait lasts (no flicker). */
  showWait = false;
  loadingMore = false;
  restoring = false;
  /** What the last Restore did when part of it was refused. @type {RestoreResult | null} */
  outcome = null;
  generation = 0;
  /** @type {import("../lib/schema.js").Schema | null} */
  schema = null;
  /** @type {{ id: number, name: string }[]} */
  projects = [];
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  waitTimer = undefined;
  filters = h("div", { class: "ct-journal__filters ct-trash__filters" });
  actions = h("div", { class: "ct-trash__actions" });
  notice = h("div", { class: "ct-trash__notice" });
  status = h("div", { class: "ct-trash__status", role: "status" });
  list = h("div", { class: "ct-trash__list" });
  onNames = () => this.drawList();

  connectedCallback() {
    this.projectId = this.params.project ? Number(this.params.project) : null;
    if (
      this.projectId !== null &&
      !(Number.isSafeInteger(this.projectId) && this.projectId > 0)
    )
      this.projectId = null;
    this.filter = readTrashFilter(
      this.embedded ? "" : location.search,
      this.projectId,
    );
    if (!this.embedded)
      document.title = `${t("trash.title")} · ${t("app.name")}`;
    const refresh = h(
      "button",
      {
        type: "button",
        class: "ct-button",
        onclick: () => void this.load(false),
      },
      t("trash.refresh"),
    );
    render(
      this,
      this.embedded
        ? h(
            "div",
            { class: "ct-admin__bar" },
            h("h2", { class: "ct-section-title" }, t("trash.title")),
            refresh,
          )
        : h(
            "div",
            { class: "ct-toolbar" },
            h(
              "div",
              { class: "ct-toolbar__left" },
              h(
                "h1",
                { class: "ct-toolbar__title", tabindex: "-1" },
                t("trash.title"),
              ),
            ),
            h("div", { class: "ct-toolbar__right" }, refresh),
          ),
      h(
        "div",
        { class: "ct-trash" },
        h(
          "p",
          { class: "ct-muted ct-trash__intro" },
          t(this.projectId !== null ? "trash.introProject" : "trash.intro"),
        ),
        this.filters,
        this.actions,
        this.notice,
        this.status,
        this.list,
      ),
    );
    links.addEventListener(NAMES_EVENT, this.onNames);
    void this.start();
  }

  /**
   * Loads the schema and the projects for the filter, then the first page. Retry and Refresh come back here while the
   * schema is missing (it failed to load).
   */
  async start() {
    const mine = ++this.generation;
    this.state = "loading";
    this.error = null;
    this.startWait();
    this.drawStatus();
    try {
      const [schema, projects] = await Promise.all([
        loadSchema(this.projectId),
        this.projectId === null ? visibleProjects() : Promise.resolve([]),
      ]);
      if (!this.isConnected || mine !== this.generation) return;
      this.schema = schema;
      links.setTypes(schema.entityTypes);
      this.projects = projects;
      for (const p of projects) links.remember("project", p.id, p.name);
      this.dropUnknownFilter();
      this.drawFilters();
      void this.load(false);
    } catch (e) {
      if (!this.isConnected || mine !== this.generation) return;
      clearTimeout(this.waitTimer);
      this.state = "failed";
      this.error = errorMessageKey(e);
      this.drawStatus();
    }
  }

  /**
   * A type from the address that this screen does not offer (renamed, retired, or studio-wide on a project's Trash) is
   * dropped, so the filter shows what is asked and can be changed; the address follows.
   */
  dropUnknownFilter() {
    const schema = this.schema;
    if (!schema || !this.filter.type) return;
    if (this.types().some((x) => x.key === this.filter.type)) return;
    this.filter = { ...this.filter, type: "" };
    if (!this.embedded)
      replaceAddress(
        location.pathname +
          writeTrashFilter(this.filter, this.projectId !== null),
      );
  }

  /** The types the filter offers: every type, or a project's types on its Trash. */
  types() {
    return (this.schema?.entityTypes ?? [])
      .filter((x) => this.projectId === null || x.projectScoped)
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  disconnectedCallback() {
    this.generation++;
    clearTimeout(this.waitTimer);
    links.removeEventListener(NAMES_EVENT, this.onNames);
  }

  /** "Loading…" appears only if the wait lasts. */
  startWait() {
    clearTimeout(this.waitTimer);
    this.showWait = false;
    this.waitTimer = setTimeout(() => {
      this.showWait = true;
      this.drawStatus();
    }, QUIET_MS);
  }

  /** @param {Partial<TrashFilter>} patch */
  change(patch) {
    this.filter = { ...this.filter, ...patch };
    if (!this.embedded)
      replaceAddress(
        location.pathname +
          writeTrashFilter(this.filter, this.projectId !== null),
      );
    this.drawFilters();
    // A new filter starts again: its rows replace the old ones, the selection goes.
    this.entries = [];
    this.selected = new Set();
    this.outcome = null;
    this.state = "loading";
    this.drawList();
    void this.load(false);
  }

  /**
   * Loads the first page (again), or the next one. A refresh keeps the rows on screen until the answer replaces them.
   * @param {boolean} append
   */
  async load(append) {
    if (!this.schema) return this.start();
    const mine = append ? this.generation : ++this.generation;
    if (append) {
      this.loadingMore = true;
      this.drawList();
    } else {
      this.error = null;
      if (this.state !== "ready") this.state = "loading";
      this.startWait();
      this.drawStatus();
    }
    try {
      const page = await api(
        "GET",
        trashPath(this.filter, { cursor: append ? this.cursor : null }),
      );
      if (mine !== this.generation) return;
      /** @type {TrashEntry[]} */
      const got = page.entries ?? [];
      this.entries = append
        ? [
            ...this.entries,
            ...got.filter(
              (e) => !this.entries.some((x) => entryKey(x) === entryKey(e)),
            ),
          ]
        : got;
      this.cursor = page.nextCursor ?? null;
      this.state = "ready";
      // Selected rows that are no longer in the Trash (restored or purged elsewhere) leave the selection.
      const present = new Set(this.entries.map(entryKey));
      for (const k of this.selected)
        if (!present.has(k)) this.selected.delete(k);
      links.load(this.entries.flatMap((e) => (e.project ? [e.project] : [])));
    } catch (e) {
      if (mine !== this.generation) return;
      this.error = errorMessageKey(e);
      if (!append && this.state !== "ready") this.state = "failed";
    } finally {
      if (mine === this.generation) {
        clearTimeout(this.waitTimer);
        this.showWait = false;
        this.loadingMore = false;
        this.drawStatus();
        this.drawList();
      }
    }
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
        h(
          "select",
          {
            class: "ct-input",
            onchange: (/** @type {Event} */ e) =>
              on(/** @type {HTMLSelectElement} */ (e.target).value),
          },
          h("option", { value: "" }, t("trash.anyType")),
          options.map((o) =>
            h(
              "option",
              { value: o.value, selected: o.value === value },
              o.label,
            ),
          ),
        ),
      );
    const types = this.types();
    // A project asked in the address that is not among the first ones listed still shows, by name once known.
    const projects =
      f.project && !this.projects.some((p) => String(p.id) === f.project)
        ? [
            ...this.projects,
            {
              id: Number(f.project),
              name:
                links.name({ type: "project", id: Number(f.project) }) ??
                `#${f.project}`,
            },
          ]
        : this.projects;
    render(
      this.filters,
      select(
        t("trash.type"),
        f.type,
        types.map((x) => ({ value: x.key, label: x.label })),
        (v) => this.change({ type: v }),
      ),
      this.projectId === null
        ? h(
            "label",
            { class: "ct-journal__filter" },
            h("span", { class: "ct-label" }, t("trash.project")),
            h(
              "select",
              {
                class: "ct-input",
                onchange: (/** @type {Event} */ e) =>
                  this.change({
                    project: /** @type {HTMLSelectElement} */ (e.target).value,
                  }),
              },
              h("option", { value: "" }, t("trash.anyProject")),
              projects.map((p) =>
                h(
                  "option",
                  { value: String(p.id), selected: String(p.id) === f.project },
                  p.name,
                ),
              ),
            ),
          )
        : null,
    );
  }

  /** The line under the filters: waiting, failed with Retry, empty, or nothing. */
  drawStatus() {
    if (this.state === "loading") {
      render(
        this.status,
        this.showWait ? h("p", { class: "ct-muted" }, t("app.loading")) : null,
      );
      return;
    }
    if (this.error) {
      render(
        this.status,
        h(
          "p",
          { class: "ct-form__error ct-trash__error", role: "alert" },
          // A list already shown stays: the error is about refreshing it.
          t(
            this.state === "ready" ? "trash.refreshFailed" : "trash.loadFailed",
            { reason: t(this.error) },
          ),
          " ",
          h(
            "button",
            {
              type: "button",
              class: "ct-link-button",
              onclick: () => void this.load(false),
            },
            t("trash.retry"),
          ),
        ),
      );
      return;
    }
    const filtered = Boolean(
      this.filter.type || (this.filter.project && this.projectId === null),
    );
    render(
      this.status,
      this.state === "ready" && !this.entries.length
        ? h(
            "div",
            { class: "ct-trash__empty" },
            icon("trash", { size: 28 }),
            h(
              "p",
              {},
              t(
                filtered
                  ? "trash.emptyFiltered"
                  : this.projectId !== null
                    ? "trash.emptyProject"
                    : "trash.empty",
              ),
            ),
          )
        : null,
    );
  }

  drawList() {
    const schema = this.schema;
    if (!schema) return;
    this.drawActions();
    this.drawNotice();
    if (!this.entries.length) {
      render(this.list);
      return;
    }
    const when = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const order = this.entries.map(entryKey);
    // A reader who may restore none of them gets one line above the list instead of a disabled checkbox per row.
    const selectable = this.entries.some((e) => e.canRestore);
    render(
      this.list,
      h(
        "table",
        { class: "ct-trash__table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            selectable
              ? h(
                  "th",
                  { class: "ct-trash__check", scope: "col" },
                  h("span", { class: "ct-visually-hidden" }, t("trash.select")),
                )
              : null,
            h("th", { scope: "col" }, t("trash.type")),
            h("th", { scope: "col" }, t("trash.name")),
            this.projectId === null
              ? h("th", { scope: "col" }, t("trash.project"))
              : null,
            h("th", { scope: "col" }, t("trash.deletedBy")),
            h("th", { scope: "col" }, t("trash.deletedAt")),
          ),
        ),
        h(
          "tbody",
          {},
          this.entries.map((e) => {
            const key = entryKey(e);
            const type = entityType(schema, e.type);
            const display = type?.fields.find(
              (f) => f.key === type.displayField,
            );
            const name =
              (display ? fieldText(schema, display, e.name) : "") ||
              `${type?.label ?? e.type} #${e.id}`;
            const projectName = e.project
              ? (links.name(e.project) ?? `#${e.project.id}`)
              : "";
            const checked = this.selected.has(key);
            return h(
              "tr",
              {
                class: `ct-trash__row${checked ? " ct-trash__row--selected" : ""}`,
                "data-key": key,
              },
              !selectable
                ? null
                : h(
                    "td",
                    { class: "ct-trash__check" },
                    h("input", {
                      type: "checkbox",
                      checked,
                      disabled: !e.canRestore || this.restoring,
                      title: e.canRestore ? "" : t("trash.cannotRestore"),
                      "aria-label": t("trash.selectOne", { name }),
                      onclick: (/** @type {Event} */ ev) =>
                        this.toggle(
                          key,
                          order,
                          /** @type {MouseEvent} */ (ev).shiftKey,
                          /** @type {HTMLInputElement} */ (ev.currentTarget)
                            .checked,
                        ),
                    }),
                  ),
              h(
                "td",
                { class: "ct-trash__type", "data-label": t("trash.type") },
                h("span", { class: "ct-badge" }, type?.label ?? e.type),
              ),
              h(
                "td",
                { class: "ct-trash__name", "data-label": t("trash.name") },
                type
                  ? h(
                      "a",
                      {
                        class: "ct-link",
                        href: recordHref(
                          schema,
                          { type: e.type, id: e.id },
                          e.project?.id ?? this.projectId,
                        ),
                      },
                      name,
                    )
                  : name,
                e.with
                  ? h(
                      "span",
                      { class: "ct-muted ct-trash__with" },
                      ` ${t("trash.withLinked", { count: e.with })}`,
                    )
                  : null,
                e.canRestore || !selectable
                  ? null
                  : h(
                      "span",
                      { class: "ct-muted ct-trash__locked" },
                      ` · ${t("trash.cannotRestore")}`,
                    ),
              ),
              this.projectId === null
                ? h(
                    "td",
                    {
                      class: "ct-trash__project",
                      "data-label": t("trash.project"),
                    },
                    projectName ||
                      h("span", { class: "ct-muted" }, t("trash.studio")),
                  )
                : null,
              h(
                "td",
                { class: "ct-trash__by", "data-label": t("trash.deletedBy") },
                e.deletedBy?.name ||
                  h("span", { class: "ct-muted" }, t("trash.unknownUser")),
              ),
              h(
                "td",
                { class: "ct-trash__at", "data-label": t("trash.deletedAt") },
                h(
                  "time",
                  { datetime: e.deletedAt },
                  when.format(new Date(e.deletedAt)),
                ),
              ),
            );
          }),
        ),
      ),
      this.cursor !== null
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button ct-trash__more",
              disabled: this.loadingMore,
              onclick: () => void this.load(true),
            },
            this.loadingMore ? t("app.loading") : t("trash.more"),
          )
        : null,
    );
  }

  /**
   * A checkbox clicked: toggles the row, or with Shift sets the range from the last click to this row's state.
   * @param {string} key
   * @param {string[]} order the rows' keys in screen order
   * @param {boolean} shift
   * @param {boolean} on the checkbox's new state
   */
  toggle(key, order, shift, on) {
    const restorable = new Set(
      this.entries.filter((e) => e.canRestore).map(entryKey),
    );
    if (shift && this.anchor !== null && order.includes(this.anchor)) {
      const a = order.indexOf(this.anchor);
      const b = order.indexOf(key);
      for (const k of order.slice(Math.min(a, b), Math.max(a, b) + 1)) {
        if (!restorable.has(k)) continue;
        if (on) this.selected.add(k);
        else this.selected.delete(k);
      }
    } else {
      if (on) this.selected.add(key);
      else this.selected.delete(key);
      this.anchor = key;
    }
    this.drawList();
  }

  /** The bar above the rows: select all loaded, the count, Restore. */
  drawActions() {
    const restorable = this.entries.filter((e) => e.canRestore);
    if (!restorable.length) {
      render(
        this.actions,
        this.entries.length
          ? h(
              "p",
              { class: "ct-muted ct-trash__readonly" },
              t("trash.readOnly"),
            )
          : null,
      );
      return;
    }
    const count = this.selected.size;
    const all = restorable.every((e) => this.selected.has(entryKey(e)));
    const box = h("input", {
      type: "checkbox",
      checked: all,
      disabled: this.restoring,
      onchange: () => {
        this.selected = all ? new Set() : new Set(restorable.map(entryKey));
        this.drawList();
      },
    });
    box.indeterminate = count > 0 && !all;
    render(
      this.actions,
      h(
        "label",
        { class: "ct-check ct-trash__all" },
        box,
        t(this.cursor !== null ? "trash.selectLoaded" : "trash.selectAll"),
      ),
      h(
        "span",
        { class: "ct-muted ct-trash__count", "aria-live": "polite" },
        count ? t("trash.selected", { count }) : "",
      ),
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--primary",
          disabled: !count || this.restoring,
          onclick: () => void this.restore(),
        },
        this.restoring
          ? t("trash.restoring")
          : count
            ? t("trash.restoreCount", { count })
            : t("trash.restore"),
      ),
      // Administrators only (ADR-0078): asks first, with the count and that it cannot be undone.
      currentUser()?.isAdmin
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--danger",
              disabled: !count || this.restoring || count > MAX_BULK,
              title:
                count > MAX_BULK
                  ? t("trash.purgeTooMany", { max: MAX_BULK })
                  : "",
              onclick: () => void this.purge(),
            },
            count ? t("trash.purgeCount", { count }) : t("trash.purge"),
          )
        : null,
    );
  }

  /** Deletes the selection for good after the person confirms; the dialog shows a refusal and stays open. */
  async purge() {
    const { items, linked } = purgeItems(this.entries, this.selected);
    if (!items.length || items.length > MAX_BULK) return;
    const text = [
      t("trash.purgeText", { count: items.length }),
      linked ? t("trash.purgeWith", { count: linked }) : "",
      t("trash.purgeWarning"),
    ]
      .filter(Boolean)
      .join(" ");
    /** @type {Promise<{ purged: number }> | null} */
    let request = null;
    await confirmAction(
      t("trash.purgeTitle", { count: items.length }),
      text,
      t("trash.purgeCount", { count: items.length }),
      async () => {
        request = api("POST", "/trash/purge", { items });
        try {
          await request;
        } catch (e) {
          // The server's own reason (a project that still holds records), not the generic "changed meanwhile".
          throw new FormError(trashErrorText(e));
        }
      },
    );
    // The dialog can be closed while the request runs: the purge still happens, so its outcome is shown either way.
    /** @type {{ purged: number } | null} */
    const res = request
      ? await /** @type {Promise<{ purged: number }>} */ (request).catch(
          () => null,
        )
      : null;
    if (!res || !this.isConnected) return;
    const gone = new Set(items.map(entryKey));
    this.entries = this.entries.filter((e) => !gone.has(entryKey(e)));
    for (const k of gone) this.selected.delete(k);
    this.outcome = null;
    this.drawList();
    showMessage(
      t("trash.purged", {
        count: /** @type {{ purged: number }} */ (res).purged,
      }),
    );
    void this.load(false);
  }

  /** What the last Restore could not do, with the server's reasons, until the next action. */
  drawNotice() {
    const o = this.outcome;
    if (!o || !o.refused.length) {
      render(this.notice);
      return;
    }
    const schema = this.schema;
    const restored = o.restored.reduce((n, r) => n + r.ids.length, 0);
    render(
      this.notice,
      h(
        "div",
        { class: "ct-trash__partial", role: "alert" },
        h(
          "p",
          {},
          restored
            ? t("trash.partial", { count: restored })
            : t("trash.refused"),
        ),
        h(
          "ul",
          {},
          o.refused.map((r) =>
            h(
              "li",
              {},
              `${(schema && entityType(schema, r.type)?.labelPlural) || r.type} (${r.ids.length}): ${trashErrorText(r.error)}`,
            ),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            class: "ct-link-button",
            onclick: () => {
              this.outcome = null;
              this.drawNotice();
            },
          },
          t("trash.dismiss"),
        ),
      ),
    );
  }

  /** Restores the selection, one request per type; Undo takes back every one that succeeded. */
  async restore() {
    if (this.restoring) return;
    const groups = restoreGroups(this.entries, this.selected);
    if (!groups.size) return;
    this.restoring = true;
    this.outcome = null;
    this.drawList();
    /** @type {RestoreResult} */
    let result;
    try {
      result = await restoreSelection(groups);
    } finally {
      this.restoring = false;
    }
    if (!this.isConnected) return;
    const back = new Set(
      result.restored.flatMap((r) => r.ids.map((id) => `${r.type}:${id}`)),
    );
    this.entries = this.entries.filter((e) => !back.has(entryKey(e)));
    for (const k of back) this.selected.delete(k);
    this.outcome = result.refused.length ? result : null;
    this.drawList();
    // The first page again: rows from further pages move up, and an emptied page is not taken for an empty Trash.
    if (back.size) void this.load(false);
    if (result.txs.length) {
      const txs = result.txs;
      showUndo(restoredText(result), async () => {
        await undoAll(txs);
        if (this.isConnected) void this.load(false);
      });
    } else if (!result.refused.length) showMessage(t("trash.nothingRestored"));
  }
}

/**
 * The Trash as a section of Administration: the same screen, studio-wide.
 * @param {HTMLElement} el
 */
export async function renderTrash(el) {
  const page = /** @type {CtTrash} */ (document.createElement("ct-trash"));
  page.embedded = true;
  render(el, page);
}

/** At most this many projects are offered in the studio-wide Trash's filter, by name. */
const PROJECT_OPTIONS = 500;

/**
 * The projects the reader may see (not only those they are a member of: an administrator sees every project's Trash),
 * by name, for the filter.
 * @returns {Promise<{ id: number, name: string }[]>}
 */
async function visibleProjects() {
  const schema = await loadSchema();
  const field =
    schema.entityTypes.find((x) => x.key === "project")?.displayField ?? null;
  const res = await api("POST", "/query", {
    type: "project",
    ...(field ? { sort: [{ field, dir: "asc" }] } : {}),
    limit: PROJECT_OPTIONS,
  });
  return (res.records ?? []).map(
    (/** @type {{ id: number, fields: Record<string, unknown> }} */ r) => ({
      id: r.id,
      name:
        field && typeof r.fields[field] === "string" && r.fields[field]
          ? String(r.fields[field])
          : `#${r.id}`,
    }),
  );
}
