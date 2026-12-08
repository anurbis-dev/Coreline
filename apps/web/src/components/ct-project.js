// A project's overview (ADR-0062, plan B1): the landing page of /projects/:project. Its widgets are data (the studio's
// `ui.overview`, or the project's own list); all of them load in one `read-many` request, each card links into the
// grid with its filter, and changes to the types they read refresh them (rule 5: `aggregates_stale`, no polling).
// Without widgets, entering a project opens the first tab of the project bar, as before (ADR-0045).

import { t, tOptional } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { formatValue } from "../lib/format.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { notesOf } from "../lib/notes.js";
import { breakdownParts, gridHref, progressRows, readManyBody, recordHref, staleWidgets, watchedTypes, widgetsOf } from "../lib/overview.js";
import { landingType } from "../lib/project-nav.js";
import { realtime } from "../lib/realtime.js";
import { navigate } from "../lib/router.js";
import { choicesOf, entityType, loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { loadUiSettings, projectNavOf } from "../lib/ui-settings.js";
import { icon } from "../ui/icons.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/overview.js").ReadResult} ReadResult
 * @typedef {import("../lib/schema.js").Schema} Schema
 */

/** Changes arriving in a burst refresh the widgets at most this often. */
const REFRESH_MS = 1500;
/** Below this a refresh is not shown as one: no "Updating…" that blinks (docs/ui-states.md, rule 9). */
const QUIET_MS = 300;

export class CtProject extends HTMLElement {
  /** @type {{ project?: string }} */
  params = {};
  /** @type {Schema | null} */
  schema = null;
  /** @type {Widget[]} */
  widgets = [];
  /** @type {Map<string, ReadResult>} */
  results = new Map();
  /** @type {Map<string, HTMLElement>} */
  cards = new Map();
  /** @type {Array<() => void>} */
  unwatch = [];
  /** Widget keys waiting for a refresh. */
  stale = new Set();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  loading = false;
  status = h("span", { class: "ct-overview__status ct-muted", role: "status", "aria-live": "polite" });
  /** The notes type, whose records open on the notes pages (ADR-0027). @type {string | null} */
  notesType = null;
  /** Cards drawn with a link name still unknown: only they are redrawn when names arrive. */
  waitingNames = new Set();
  /** The card being drawn, for `waitingNames`. @type {string | null} */
  drawing = null;
  onNames = () => {
    this.setTitle();
    const keys = [...this.waitingNames];
    this.waitingNames.clear();
    for (const w of this.widgets) if (keys.includes(w.key)) this.draw(w);
  };

  get projectId() {
    return Number(this.params.project);
  }

  connectedCallback() {
    const id = this.projectId;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    Promise.all([loadSchema(id), loadUiSettings()]).then(
      ([schema, ui]) => {
        if (!this.isConnected) return;
        const widgets = widgetsOf(ui, id);
        if (!widgets.length) return this.enterFirstTab(schema, ui);
        this.start(schema, widgets);
      },
      (e) =>
        render(
          this,
          h(
            "p",
            { class: "ct-page__loading ct-form__error", role: "alert" },
            t(errorMessageKey(e)),
            " ",
            h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => this.isConnected && this.connectedCallback() }, t("overview.retry")),
          ),
        ),
    );
  }

  disconnectedCallback() {
    for (const stop of this.unwatch) stop();
    this.unwatch = [];
    this.stale.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    links.removeEventListener(NAMES_EVENT, this.onNames);
  }

  /**
   * No overview configured: the first tab of the project bar, as before the overview existed.
   * @param {Schema} schema
   * @param {Record<string, unknown>} ui
   */
  enterFirstTab(schema, ui) {
    const id = this.projectId;
    const first = landingType(schema.entityTypes, projectNavOf(ui));
    const notes = notesOf(schema);
    if (first) navigate(notes && first === notes.type.key ? `/projects/${id}/notes` : `/projects/${id}/${first}`, { replace: true });
    else
      render(
        this,
        h("p", { class: "ct-muted" }, t("project.noTypes")),
        // With nothing switched on, the way to switch something on.
        currentUser()?.isAdmin ? h("p", { class: "ct-project__actions" }, h("a", { class: "ct-button", href: `/admin/projects/${id}` }, t("admin.projectSettings"))) : null,
      );
  }

  /**
   * @param {Schema} schema
   * @param {Widget[]} widgets
   */
  start(schema, widgets) {
    this.schema = schema;
    this.widgets = widgets;
    links.setTypes(schema.entityTypes);
    links.addEventListener(NAMES_EVENT, this.onNames);
    this.notesType = notesOf(schema)?.type.key ?? null;
    this.setTitle();
    const grid = h("div", { class: "ct-overview__grid" });
    for (const w of widgets) {
      const card = h("section", { class: `ct-overview__card ct-overview__card--${w.display}`, "aria-busy": "true" });
      this.cards.set(w.key, card);
      grid.append(card);
    }
    render(
      this,
      h(
        "div",
        { class: "ct-toolbar" },
        h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("overview.title")), this.status),
      ),
      h("div", { class: "ct-overview" }, grid),
    );
    this.drawAll();
    void this.load(widgets.map((w) => w.key));
    this.watch();
  }

  /** The tab's title, with the project's name once it is known. */
  setTitle() {
    const name = links.name({ type: "project", id: this.projectId });
    document.title = `${t("overview.title")} · ${name ?? t("app.name")}`;
  }

  /**
   * Loads some widgets (all at first) in one request; a known answer stays on screen while it is refreshed, and a card
   * is redrawn only when its answer changed (focus and pictures stay).
   * @param {string[]} keys
   */
  async load(keys) {
    if (this.loading) {
      for (const k of keys) this.stale.add(k);
      return;
    }
    this.loading = true;
    const first = this.results.size === 0;
    const quiet = setTimeout(() => {
      if (!first) this.status.textContent = t("overview.updating");
    }, QUIET_MS);
    const list = this.widgets.filter((w) => keys.includes(w.key));
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const { results } = await api("POST", "/read-many", readManyBody(list, this.projectId, zone));
      if (!this.isConnected) return;
      for (const w of list) {
        const r = results?.[w.key];
        const next = r && typeof r.status === "number" ? r : { status: 500, body: null };
        const before = this.results.get(w.key);
        this.results.set(w.key, next);
        if (!before || JSON.stringify(before) !== JSON.stringify(next)) this.draw(w);
      }
      this.status.textContent = "";
    } catch (e) {
      if (!this.isConnected) return;
      // Cards with an answer keep it; cards still empty say what went wrong and offer to try again (status 0: the
      // request itself failed, kept so a redraw shows it again, not "Loading…").
      for (const w of list)
        if (!this.results.has(w.key) || this.results.get(w.key)?.status === 0) {
          this.results.set(w.key, { status: 0, body: { message: t(errorMessageKey(e)) } });
          this.draw(w);
        }
      this.status.textContent = first ? "" : t("overview.updateFailed");
    } finally {
      clearTimeout(quiet);
      this.loading = false;
      if (this.isConnected && this.stale.size) this.schedule();
    }
  }

  /**
   * One subscription per type the widgets read (and, for the activity feed, per project type), each to an empty view
   * that only asks for `aggregates_stale`. The signal is studio-wide: a change in another project refreshes too, at
   * most every REFRESH_MS; scoping it to the project needs a server change (ADR-0062 follow-up).
   */
  watch() {
    for (const type of watchedTypes(this.widgets, this.schema?.entityTypes ?? [])) {
      let first = true;
      const stop = realtime.subscribe({ type, filter: { field: "id", op: "is", value: 0 }, aggregates: {} }, (msg) => {
        if (msg.t === "aggregates_stale") this.markStale(staleWidgets(this.widgets, type));
        else if (msg.t === "view") {
          // The first view confirms the subscription; later ones follow a reconnect, when changes may have been missed.
          if (!first) this.markStale(staleWidgets(this.widgets, type));
          first = false;
        }
      });
      this.unwatch.push(stop);
    }
  }

  /** @param {string[]} keys */
  markStale(keys) {
    for (const k of keys) this.stale.add(k);
    this.schedule();
  }

  /**
   * Try again on a failed card: it shows "Loading…" at once, and loads now (or right after the load running).
   * @param {Widget} w
   */
  retry(w) {
    this.results.delete(w.key);
    this.draw(w);
    if (this.loading) this.stale.add(w.key);
    else void this.load([w.key]);
  }

  schedule() {
    if (this.timer !== undefined || !this.isConnected) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const keys = [...this.stale];
      this.stale.clear();
      if (keys.length) void this.load(keys);
    }, REFRESH_MS);
  }

  drawAll() {
    for (const w of this.widgets) this.draw(w);
  }

  /** @param {Widget} w */
  titleOf(w) {
    return (w.titleKey ? tOptional(w.titleKey) : null) ?? w.title ?? (w.type ? (this.schema && entityType(this.schema, w.type)?.labelPlural) ?? w.type : w.key);
  }

  /**
   * A card's heading: the title, a link into the grid with the widget's filter when it names a type.
   * @param {Widget} w
   * @param {string | number | null} [count]
   */
  header(w, count = null) {
    const href = gridHref(w, this.projectId, { notesType: this.notesType });
    const title = this.titleOf(w);
    return h(
      "header",
      { class: "ct-overview__head" },
      h("h2", { class: "ct-overview__title" }, href ? h("a", { href, class: "ct-overview__link" }, title) : title),
      count !== null ? h("span", { class: "ct-count ct-num" }, String(count)) : null,
    );
  }

  /** @param {Widget} w */
  draw(w) {
    const card = this.cards.get(w.key);
    if (!card) return;
    const r = this.results.get(w.key);
    if (!r) {
      card.setAttribute("aria-busy", "true");
      render(card, this.header(w), h("p", { class: "ct-muted ct-overview__state", role: "status" }, t("app.loading")));
      return;
    }
    card.removeAttribute("aria-busy");
    if (r.status !== 200) {
      this.drawFailure(w, r.status === 0 ? String(r.body?.message ?? t("overview.failed")) : r.status === 403 ? t("overview.forbidden") : t("overview.failed"));
      return;
    }
    this.drawing = w.key;
    try {
      this.drawBody(w, card, r.body);
    } finally {
      this.drawing = null;
    }
  }

  /**
   * @param {Widget} w
   * @param {HTMLElement} card
   * @param {any} body
   */
  drawBody(w, card, body) {
    switch (w.display) {
      case "progress":
        return render(card, ...this.progress(w, body));
      case "breakdown":
        return render(card, ...this.breakdown(w, body));
      case "list":
        return render(card, ...this.list(w, body));
      case "strip":
        return render(card, ...this.strip(w, body));
      case "activity":
        return render(card, ...this.activity(w, body));
      case "team":
        return render(card, ...this.team(w, body));
    }
  }

  /**
   * @param {Widget} w
   * @param {string} message
   */
  drawFailure(w, message) {
    const card = this.cards.get(w.key);
    if (!card) return;
    card.removeAttribute("aria-busy");
    render(
      card,
      this.header(w),
      h(
        "p",
        { class: "ct-overview__state ct-form__error", role: "alert" },
        message,
        " ",
        h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => this.retry(w) }, t("overview.retry")),
      ),
    );
  }

  /** @param {Widget} w */
  empty(w) {
    return [this.header(w, 0), h("p", { class: "ct-muted ct-overview__state" }, t("overview.empty"))];
  }

  /**
   * The field a widget's breakdown or grouping is about, to label and color values.
   * @param {string | undefined} typeKey
   * @param {unknown} path
   */
  fieldOf(typeKey, path) {
    if (!this.schema || !typeKey || typeof path !== "string" || path.includes(".")) return null;
    return entityType(this.schema, typeKey)?.fields.find((f) => f.key === path.split(":")[0]) ?? null;
  }

  /**
   * A value's label and color: a choice by its list, a link by its record's name.
   * @param {import("../lib/schema.js").Field | null} field
   * @param {unknown} value
   */
  label(field, value) {
    if (value === null || value === undefined) return { text: t("filter.noValue"), color: null };
    if (value && typeof value === "object" && "type" in value && "id" in value) {
      const name = links.name(/** @type {{ type: string, id: number }} */ (value));
      if (name === undefined && this.drawing) this.waitingNames.add(this.drawing);
      return { text: name ?? "…", color: null };
    }
    if (field && this.schema) {
      const choice = choicesOf(this.schema, field).find((c) => c.key === value);
      if (choice) return { text: choice.label ?? String(value), color: choice.color ?? null };
    }
    return { text: String(value), color: null };
  }

  /**
   * A bar of colored parts, widths by count; each part opens the grid filtered to its value.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {{ value: unknown, count: number }[]} parts
   * @param {unknown} [scope] a condition every part's link keeps (one row of a progress widget)
   */
  bar(w, field, parts, scope) {
    parts = this.ordered(field, parts);
    const total = parts.reduce((n, p) => n + p.count, 0);
    const bar = h("div", { class: "ct-overview__bar", role: "img" });
    /** @type {string[]} */
    const names = [];
    for (const p of parts) {
      const { text, color } = this.label(field, p.value);
      const name = t("summary.part", { label: text, count: p.count });
      names.push(name);
      const cond = field ? (p.value === null ? { field: field.key, op: "is_null" } : { field: field.key, op: "is", value: p.value }) : null;
      const href = gridHref(w, this.projectId, { extra: scope && cond ? { and: [scope, cond] } : (cond ?? scope), notesType: this.notesType });
      const seg = h(href ? "a" : "span", { class: "ct-overview__part", title: name, ...(href ? { href, "aria-label": name } : {}) });
      seg.style.flexGrow = String(p.count);
      if (color) seg.style.background = color;
      bar.append(seg);
    }
    bar.setAttribute("aria-label", `${names.join(", ")}. ${t("summary.total", { count: total })}`);
    return bar;
  }

  /**
   * Parts in the order of the field's choices (a status list reads left to right as work moves on), others after.
   * @param {import("../lib/schema.js").Field | null} field
   * @param {{ value: unknown, count: number }[]} parts
   */
  ordered(field, parts) {
    if (!field || !this.schema) return parts;
    const order = choicesOf(this.schema, field).map((c) => c.key);
    const at = (/** @type {unknown} */ v) => {
      const i = order.indexOf(/** @type {string} */ (v));
      return i < 0 ? order.length : i;
    };
    return [...parts].sort((a, b) => at(a.value) - at(b.value));
  }

  /** The values of a breakdown with their counts, as a legend under its bar. */
  legend(/** @type {import("../lib/schema.js").Field | null} */ field, /** @type {{ value: unknown, count: number }[]} */ parts) {
    parts = this.ordered(field, parts);
    return h(
      "ul",
      { class: "ct-overview__legend" },
      parts.map((p) => {
        const { text, color } = this.label(field, p.value);
        const dot = h("span", { class: "ct-overview__dot", "aria-hidden": "true" });
        if (color) dot.style.background = color;
        return h("li", {}, dot, text, " ", h("span", { class: "ct-num ct-muted" }, String(p.count)));
      }),
    );
  }

  /**
   * Progress by a grouping (by step): one bar per group.
   * @param {Widget} w
   * @param {any} body
   */
  progress(w, body) {
    const rows = progressRows(body);
    if (!rows.length) return this.empty(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const agg = Array.isArray(w.body.aggregates) ? w.body.aggregates.find((/** @type {any} */ a) => a?.op === "breakdown") : null;
    const field = this.fieldOf(type, agg?.field);
    const groupBy = Array.isArray(w.body.groupBy) ? w.body.groupBy[0] : null;
    const groupPath = typeof groupBy === "string" ? groupBy : groupBy?.field;
    const groupField = this.fieldOf(type, groupPath);
    return [
      this.header(w, rows.reduce((n, r) => n + r.total, 0)),
      h(
        "ul",
        { class: "ct-overview__rows" },
        rows.map((r) => {
          const { text } = this.label(groupField, r.by);
          const scope = groupField ? (r.by === null ? { field: groupField.key, op: "is_null" } : { field: groupField.key, op: "is", value: r.by }) : undefined;
          return h(
            "li",
            { class: "ct-overview__row" },
            h("span", { class: "ct-overview__row-label" }, text),
            this.bar(w, field, r.parts, scope),
            h("span", { class: "ct-num ct-muted ct-overview__row-count" }, String(r.total)),
          );
        }),
      ),
    ];
  }

  /**
   * Records by one field's values (shots by status): a bar and its legend.
   * @param {Widget} w
   * @param {any} body
   */
  breakdown(w, body) {
    const parts = breakdownParts(body);
    if (!parts.length) return this.empty(w);
    const field = this.fieldOf(/** @type {string | undefined} */ (w.body.type), w.body.field);
    return [this.header(w, parts.reduce((n, p) => n + p.count, 0)), this.bar(w, field, parts), this.legend(field, parts)];
  }

  /**
   * Records (overdue tasks, open notes): their names, linked to their pages, with a status and a date when they have one.
   * @param {Widget} w
   * @param {any} body
   */
  list(w, body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    if (!records.length) return this.empty(w);
    const type = this.schema && typeof w.body.type === "string" ? entityType(this.schema, w.body.type) : null;
    if (!type || !this.schema) return this.empty(w);
    const status = type.fields.find((f) => f.type === "status");
    const date = type.fields.find((f) => (f.type === "date" || f.type === "datetime") && Array.isArray(w.body.sort) && w.body.sort.some((/** @type {any} */ s) => s?.field === f.key));
    const link = type.fields.find((f) => f.type === "entity" && !["project"].includes(f.key) && f.targets?.some((x) => x !== "project" && x !== "person"));
    const all = gridHref(w, this.projectId, { notesType: this.notesType });
    const more = body?.nextCursor && all ? h("a", { class: "ct-overview__more", href: all }, t("overview.more")) : null;
    return [
      this.header(w, body?.nextCursor ? `${records.length}+` : records.length),
      h(
        "ul",
        { class: "ct-overview__items" },
        records.map((/** @type {any} */ r) => {
          const name = type.displayField ? String(r.fields[type.displayField] ?? "") : `#${r.id}`;
          const owner = link && r.fields[link.key] ? this.label(null, r.fields[link.key]).text : null;
          return h(
            "li",
            { class: "ct-overview__item" },
            h("a", { href: recordHref({ type: type.key, id: r.id }, this.projectId, type, this.notesType), class: "ct-overview__item-name" }, owner ? `${owner} · ${name || `#${r.id}`}` : name || `#${r.id}`),
            status && r.fields[status.key] !== undefined ? this.chip(status, r.fields[status.key]) : null,
            date && r.fields[date.key] ? h("span", { class: "ct-num ct-muted ct-overview__item-date" }, formatValue(date, r.fields[date.key])) : null,
          );
        }),
      ),
      more,
    ];
  }

  /**
   * @param {import("../lib/schema.js").Field} field
   * @param {unknown} value
   */
  chip(field, value) {
    const { text, color } = this.label(field, value);
    const chip = h("span", { class: "ct-chip ct-chip--static" }, h("span", { class: "ct-chip__dot", "aria-hidden": "true" }), text);
    if (color) chip.style.setProperty("--ct-chip-color", color);
    return chip;
  }

  /**
   * The latest records with their pictures (versions).
   * @param {Widget} w
   * @param {any} body
   */
  strip(w, body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    if (!records.length) return this.empty(w);
    const type = this.schema && typeof w.body.type === "string" ? entityType(this.schema, w.body.type) : null;
    if (!type) return this.empty(w);
    const thumbKey = Array.isArray(w.body.columns) ? (w.body.columns.find((/** @type {any} */ c) => c?.thumbnail === true)?.key ?? "@thumbnail") : null;
    return [
      this.header(w),
      h(
        "ul",
        { class: "ct-overview__strip" },
        records.map((/** @type {any} */ r) => {
          const pic = thumbKey ? r.columns?.[thumbKey] : null;
          const name = type.displayField ? String(r.fields[type.displayField] ?? "") : `#${r.id}`;
          return h(
            "li",
            { class: "ct-overview__tile" },
            h(
              "a",
              { href: recordHref({ type: type.key, id: r.id }, this.projectId, type, this.notesType), class: "ct-overview__tile-link" },
              h(
                "span",
                { class: "ct-overview__pic" },
                pic?.url ? h("img", { src: pic.url, alt: "", loading: "lazy", decoding: "async" }) : pic?.processing ? h("span", { class: "ct-muted" }, t("overview.processing")) : icon("play"),
              ),
              h("span", { class: "ct-overview__tile-name" }, name || `#${r.id}`),
            ),
          );
        }),
      ),
    ];
  }

  /**
   * The project's latest changes: who did what to which record, newest first.
   * @param {Widget} w
   * @param {any} body
   */
  activity(w, body) {
    const events = Array.isArray(body?.events) ? body.events : [];
    if (!events.length) return this.empty(w);
    const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
    return [
      this.header(w),
      h(
        "ol",
        { class: "ct-overview__events" },
        events.map((/** @type {any} */ e) => {
          const type = this.schema ? entityType(this.schema, e.type) : null;
          const what = type ? type.label : e.type;
          const name = e.display ?? `#${e.id}`;
          const key = e.op === "create" ? "overview.eventCreated" : e.op === "delete" ? "overview.eventDeleted" : e.op === "restore" ? "overview.eventRestored" : "overview.eventUpdated";
          const target = e.op === "delete" || !type ? h("span", {}, name) : h("a", { href: recordHref({ type: e.type, id: e.id }, this.projectId, type, this.notesType) }, name);
          return h(
            "li",
            { class: "ct-overview__event" },
            h("span", {}, h("strong", {}, e.actor?.name ?? t("overview.server")), " ", t(key, { type: what }), " ", target),
            h("time", { class: "ct-muted ct-num", datetime: String(e.at) }, when.format(new Date(e.at))),
          );
        }),
      ),
    ];
  }

  /**
   * The project's members and their roles here.
   * @param {Widget} w
   * @param {any} body
   */
  team(w, body) {
    const members = Array.isArray(body?.members) ? body.members.filter((/** @type {any} */ m) => m?.user?.active !== false) : [];
    if (!members.length) return this.empty(w);
    return [
      this.header(w, members.length),
      h(
        "ul",
        { class: "ct-overview__team" },
        members.map((/** @type {any} */ m) =>
          h(
            "li",
            { class: "ct-overview__member" },
            h("span", { class: "ct-overview__avatar", "aria-hidden": "true" }, initials(String(m.user?.name ?? m.user?.login ?? "?"))),
            h("span", {}, String(m.user?.name ?? m.user?.login ?? "")),
          ),
        ),
      ),
    ];
  }
}

/** @param {string} name */
function initials(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
}
