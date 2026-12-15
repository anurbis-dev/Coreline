// The views menu of an entity page (ADR-0021, plan point 10): a button next to the type's title with the view the
// page was opened from (marked when the page has changed since), and a menu of the person's own views and the
// shared ones, with Save, Save as…, Rename…, Share, Discard changes and Delete…. A view carries the filter with the
// panel's ticks, sort, columns, grouping, panel sections and summaries (lib/saved-views.js).

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { confirmAction, openForm } from "../../lib/form.js";
import { viewChanged } from "../../lib/saved-views.js";
import { currentUser } from "../../lib/session.js";
import { icon } from "../../ui/icons.js";
import { openMenu } from "../../ui/popover.js";
import { showError } from "../../ui/toast.js";
import { openDefaults, setAsDefault } from "./view-defaults.js";

/**
 * @typedef {import("../../lib/saved-views.js").SavedView} SavedView
 * @typedef {import("../../lib/saved-views.js").ViewDefinition} ViewDefinition
 * @typedef {{
 *   typeKey: () => string | null,
 *   projectId: () => number | null,
 *   viewId: () => number | undefined,
 *   definition: () => ViewDefinition | null,
 *   normalized: (definition: ViewDefinition) => ViewDefinition | null,
 *   apply: (view: SavedView | null) => void,
 *   fieldLabel: (key: string) => string,
 * }} ViewsHost the page the menu works for: its saved view, its state as a definition, a definition as the page
 *   would load it (so a view does not look changed only because the schema added a field since), and applying a view
 *   (null: leave the view, the page stays as it is), and a field's label for the default views check
 * @typedef {{ view: number, name: string, role: string | null, project: number | null }} ReaderDefault
 */

/**
 * A menu item's hint: who owns the view (or that the reader shared it), with "Default" in front for the reader's default.
 * @param {SavedView} v
 * @param {number | undefined} me
 * @param {boolean} isDefault
 * @returns {{ hint?: string }}
 */
function viewHint(v, me, isDefault) {
  const owner = v.owner.id !== me ? v.owner.name : v.shared ? t("views.sharedMark") : null;
  const parts = [isDefault ? t("views.defaultMark") : null, owner].filter((x) => x !== null);
  return parts.length ? { hint: parts.join(" · ") } : {};
}

export class ViewsMenu {
  /** @type {SavedView[] | null} the views of this type and project; null until loaded */
  views = null;
  /** @type {ReaderDefault | null} the view this reader gets by default on the page (ADR-0065) */
  defaultView = null;
  /** Whether the reader may set the page's default views. */
  canSetDefaults = false;
  /** The views are being asked for: the button says so. */
  loading = false;
  button = h("button", { type: "button", class: "ct-views-button", "aria-haspopup": "menu" });

  /** @param {ViewsHost} host */
  constructor(host) {
    this.host = host;
    this.button.addEventListener("click", () => void this.open());
    this.draw();
  }

  /** The view the page was opened from, when it is loaded and still there. */
  active() {
    const id = this.host.viewId();
    return id === undefined ? null : (this.views?.find((v) => v.id === id) ?? null);
  }

  /** Whether the page differs from its view. */
  changed() {
    const view = this.active();
    const now = this.host.definition();
    const saved = view ? this.host.normalized(view.definition) : null;
    return Boolean(view && now && saved && viewChanged(saved, now));
  }

  /** Asks the server for the views of the page's type and project. */
  async load() {
    const type = this.host.typeKey();
    if (!type) return;
    const project = this.host.projectId();
    this.loading = true;
    this.draw();
    try {
      const res = /** @type {{ views: SavedView[], default?: ReaderDefault | null, canSetDefaults?: boolean }} */ (
        await api("GET", `/views?type=${encodeURIComponent(type)}${project === null ? "" : `&project=${project}`}`)
      );
      this.views = res.views;
      this.defaultView = res.default ?? null;
      this.canSetDefaults = res.canSetDefaults === true;
    } finally {
      this.loading = false;
      this.draw();
    }
  }

  /** Redraws the button: the view's name, or "Views"; a dot when the page has changed since. */
  draw() {
    const view = this.active();
    const changed = view !== null && this.changed();
    const id = this.host.viewId();
    const name = view ? view.name : id !== undefined && this.loading ? t("views.loading") : t("views.title");
    this.button.title = changed ? t("views.changedHint") : t("views.menu");
    this.button.setAttribute("aria-busy", String(this.loading));
    this.button.classList.toggle("ct-views-button--active", view !== null);
    render(this.button, icon("bookmark", { size: 14 }), h("span", { class: "ct-views-button__name" }, name), changed ? h("span", { class: "ct-views-button__dot", "aria-label": t("views.changed") }) : null, icon("chevron-down", { size: 12 }));
  }

  /** Opens the menu with the views as the server has them now. */
  async open() {
    // A click while the list is first asked for does nothing more: the button says it is busy.
    if (this.loading && this.views === null) return;
    if (this.views === null) {
      try {
        await this.load();
      } catch (e) {
        // The list cannot be read: the menu still offers to save the page as a view.
        showError(e);
      }
    } else {
      // Opened at once from the list read before (after the menu is drawn: the refresh redraws the button, and the
      // popover tells a closing press on it by its parts).
      queueMicrotask(() => this.refresh());
    }
    const me = currentUser()?.id;
    /** @type {SavedView[]} */
    const views = this.views ?? [];
    const view = this.active();
    const changed = this.changed();
    const editable = view?.editable === true;
    /** @type {(v: SavedView) => import("../../ui/popover.js").MenuItem} */
    const item = (v) =>
      v.fits === false
        ? // Its filter goes through fields hidden from this reader: listed, not usable.
          { label: v.name, disabled: true, hint: t("views.unfit") }
        : {
            label: v.name,
            active: v.id === view?.id,
            ...viewHint(v, me, v.id === this.defaultView?.view),
            onSelect: () => this.host.apply(v),
          };
    // The reader's default view, when it is not the one open (ADR-0065).
    const fallback = this.defaultView && this.defaultView.view !== view?.id ? (views.find((v) => v.id === this.defaultView?.view && v.fits !== false) ?? null) : null;
    const type = this.host.typeKey();
    const project = this.host.projectId();
    const mine = views.filter((v) => v.owner.id === me);
    const others = views.filter((v) => v.owner.id !== me);
    openMenu({
      anchor: this.button,
      items: [
        ...(mine.length ? [{ heading: t("views.mine") }, ...mine.map(item)] : []),
        ...(others.length ? [{ heading: t("views.shared") }, ...others.map(item)] : []),
        ...(views.length === 0 ? [{ heading: t("views.none") }] : []),
        { separator: true },
        ...(view && editable ? [{ label: t("views.save"), icon: "check", disabled: !changed, onSelect: () => void this.save(view) }] : []),
        { label: t("views.saveAs"), icon: "plus", onSelect: () => void this.saveAs() },
        ...(view && changed ? [{ label: t("views.discard"), icon: "undo", onSelect: () => this.host.apply(view) }] : []),
        ...(view && editable
          ? [
              { label: t("views.rename"), icon: "pencil", onSelect: () => void this.rename(view) },
              { label: t("views.share"), checked: view.shared, onSelect: () => void this.patch(view, { shared: !view.shared }) },
              { label: t("views.delete"), icon: "trash", danger: true, onSelect: () => void this.remove(view) },
            ]
          : []),
        ...(view ? [{ label: t("views.leave"), icon: "x", onSelect: () => this.host.apply(null) }] : []),
        ...(fallback ? [{ label: t("views.openDefault"), icon: "layout", onSelect: () => this.host.apply(fallback) }] : []),
        ...(this.canSetDefaults && type
          ? [
              { separator: true },
              ...(view?.shared ? [{ label: t("views.setDefault"), icon: "pin", onSelect: () => void this.setDefault(type, project, view) }] : []),
              { label: t("views.defaults"), icon: "settings", onSelect: () => openDefaults({ type, project, fieldLabel: this.host.fieldLabel, onChange: () => this.refresh() }) },
            ]
          : []),
      ],
    });
  }

  /** Asks for the list again for the next time (a view renamed, shared or deleted meanwhile); a page whose view is gone leaves it. */
  refresh() {
    void this.load().then(
      () => {
        if (this.host.viewId() !== undefined && !this.active()) this.host.apply(null);
      },
      () => {},
    );
  }

  /**
   * @param {string} type
   * @param {number | null} project
   * @param {SavedView} view
   */
  async setDefault(type, project, view) {
    try {
      if (await setAsDefault({ type, project, view })) this.refresh();
    } catch (e) {
      showError(e);
    }
  }

  /** @param {SavedView} view */
  async save(view) {
    const definition = this.host.definition();
    if (definition) await this.patch(view, { definition });
  }

  /**
   * Changes a view, with its version: a view changed meanwhile by someone else is refused, not overwritten.
   * @param {SavedView} view
   * @param {{ name?: string, shared?: boolean, definition?: ViewDefinition }} change
   */
  async patch(view, change) {
    try {
      const next = /** @type {SavedView} */ (await api("PATCH", `/views/${view.id}`, { ...change, version: view.version }));
      this.replace(next);
    } catch (e) {
      showError(e);
      void this.load().catch(() => {});
    }
  }

  async saveAs() {
    const type = this.host.typeKey();
    const definition = this.host.definition();
    if (!type || !definition) return;
    const project = this.host.projectId();
    await openForm({
      title: t("views.saveAs"),
      submitLabel: t("views.saveSubmit"),
      fields: [
        { key: "name", label: t("views.name"), type: "text", required: true, value: "" },
        { key: "shared", label: project === null ? t("views.shareAll") : t("views.shareProject"), type: "checkbox", value: false },
      ],
      submit: async (values) => {
        const view = /** @type {SavedView} */ (await api("POST", "/views", { entityType: type, project, name: String(values.name).trim(), shared: Boolean(values.shared), definition }));
        this.views = [...(this.views ?? []), view];
        this.host.apply(view);
      },
    });
  }

  /** @param {SavedView} view */
  async rename(view) {
    await openForm({
      title: t("views.rename"),
      fields: [{ key: "name", label: t("views.name"), type: "text", required: true, value: view.name }],
      submit: async (values) => {
        const next = /** @type {SavedView} */ (await api("PATCH", `/views/${view.id}`, { name: String(values.name).trim(), version: view.version }));
        this.replace(next);
      },
    });
  }

  /** @param {SavedView} view */
  async remove(view) {
    await confirmAction(t("views.delete"), t("views.deleteText", { name: view.name }), t("views.deleteSubmit"), async () => {
      await api("DELETE", `/views/${view.id}`);
      this.views = (this.views ?? []).filter((v) => v.id !== view.id);
      if (this.host.viewId() === view.id) this.host.apply(null);
      this.draw();
    });
  }

  /** @param {SavedView} next */
  replace(next) {
    this.views = (this.views ?? []).map((v) => (v.id === next.id ? next : v));
    this.draw();
  }
}
