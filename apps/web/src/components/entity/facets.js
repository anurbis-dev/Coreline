// The Filters panel (ADR-0034, plan F1, ADR-0048): sections with counts, compiled to the one filter language, and the
// full filter builder behind them. On a desktop it is docked on the right of the page, in the inspector's place; on a
// phone it opens from the Filter button. Holding Ctrl collects several choices and applies them when Ctrl is
// released, so a big view is not filtered again after every tick.
// Rules: values ticked in one section combine with OR, sections combine with AND, and AND with the advanced filter.
// A section's counts leave out its own ticks, so the other values stay countable. All open sections are counted in
// one request (the batch form of /api/group-counts).
// Section kinds: values (choices, links, lists, through link paths too), dates (presets, periods with counts, a
// range), numbers (bands with counts when the section has a bucket, a range) and text ("contains").

import { t } from "../../i18n/index.js";
import { api, errorMessageKey } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { PATH_SEPARATOR, pathChoices, resolvePath } from "../../lib/field-paths.js";
import { DATE_PRESETS, LIST_TYPES, bucketRange, changeSections, panelSections, sectionKind, watchSpec } from "../../lib/filter-panel.js";
import { formatValue } from "../../lib/format.js";
import { clearedFilters, countConditions, facetCondition, viewFilter } from "../../lib/grid-state.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { realtime } from "../../lib/realtime.js";
import { choicesOf } from "../../lib/schema.js";
import { accordion, checkItem, iconButton } from "../../ui/controls.js";
import { icon } from "../../ui/icons.js";
import { openMenu, openPopover } from "../../ui/popover.js";
import { editFilter } from "../ct-filter-dialog.js";

/**
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/grid-state.js").GridState} GridState
 * @typedef {import("../../lib/filter-panel.js").Section} Section
 * @typedef {import("../../lib/filter-panel.js").SectionSpec} SectionSpec
 * @typedef {{ schema: Schema, type: EntityType, projectId: number | null, extra?: unknown, state: () => GridState,
 *   update: (state: GridState) => void, sections?: () => unknown[] | null, setSections?: (specs: SectionSpec[] | null) => void,
 *   studio?: () => Record<string, unknown[]> | null, onClose?: () => void, docked?: boolean, beforeDialog?: () => void }} FacetOptions
 *   `sections` / `setSections`: the person's section list (page config); without them the defaults are shown and
 *   cannot be changed. `studio`: the studio's default sections (`ui.filterSections`). `onClose`: a close button in
 *   the head (the docked panel). `beforeDialog`: called before the advanced filter dialog opens (the popover closes,
 *   so Escape reaches the dialog).
 */

/** Values shown before "Show more". */
const PAGE = 8;
/** A section gets a search box from this many values. */
const SEARCH_FROM = 9;
/** Dates are counted by week unless the section names another period. */
const DATE_BUCKET = "week";
/** Sections one /group-counts request counts at most (the server's limit, ADR-0048). */
const MAX_BATCH = 20;
/** Counts are re-run at most this often while changes arrive (rule 5). */
const STALE_MS = 1000;
/** Typing in a text or range box filters after this pause. */
const TYPING_MS = 400;

/**
 * An instant as a datetime-local input shows it: the reader's local wall time, to the minute.
 * @param {string} iso
 */
function localInput(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Number of active filter parts: ticked sections and advanced conditions.
 * @param {GridState} state
 */
export function activeFilterCount(state) {
  return countConditions(state.filter) + Object.values(state.facets ?? {}).filter((v) => v.length).length;
}

/**
 * Whether ticks under a key (a field path of the type) match lists: the type's view filter asks this.
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {(key: string) => boolean}
 */
export function listKeys(schema, type) {
  return (key) => LIST_TYPES.has(resolvePath(schema, type.key, key)?.field.type ?? "");
}

/**
 * A ticked value as people read it: "(none)", a link's name, a choice's label, Yes / No, a preset, a period or a
 * range, a search text.
 * @param {Schema} schema
 * @param {Field} f
 * @param {unknown} value
 */
export function facetLabel(schema, f, value) {
  if (value === null || value === undefined) return t("filter.noValue");
  if (typeof value === "object" && !("id" in value)) {
    const v = /** @type {Record<string, any>} */ (value);
    if (typeof v.preset === "string") return f.type === "date" || f.type === "datetime" ? t(`filter.preset.${v.preset}`) : t("filter.noValue");
    if (typeof v.contains === "string") return t("filter.containsValue", { text: v.contains });
    if (v.range) {
      const show = (/** @type {unknown} */ x) => (x === undefined || x === null || x === "" ? "" : formatValue(f, x));
      const from = show(v.range.gte);
      const to = show(v.range.lte ?? v.range.lt);
      if (from && to) return from === to ? from : t("filter.rangeBoth", { from, to });
      return from ? t("filter.rangeFrom", { from }) : t("filter.rangeTo", { to });
    }
  }
  if (f.type === "entity" || f.type === "multi_entity") return links.name(/** @type {{ type: string, id: number }} */ (value)) ?? "…";
  if (f.type === "checkbox") return t(value ? "filter.yes" : "filter.no");
  const choice = choicesOf(schema, f).find((c) => c.key === value);
  return choice?.label ?? String(value);
}

/**
 * The panel's content: an element that stays, with `refresh` for when the data or the filter changed elsewhere.
 * @param {FacetOptions} o
 * @returns {{ el: HTMLElement, refresh: () => void, destroy: (apply?: boolean) => void }}
 */
export function createFacets(o) {
  /** Counts per section key. @type {Record<string, { groups: { value: unknown, count: number }[], truncated: boolean }>} */
  const options = {};
  /** @type {Record<string, string>} */
  const failed = {};
  /** @type {Record<string, boolean>} */
  const opened = {};
  /** @type {Record<string, number>} */
  const limits = {};
  /** @type {Record<string, string>} */
  const searches = {};
  /** Inputs kept across redraws, so typing is never cut by a refresh. @type {Record<string, HTMLInputElement>} */
  const inputs = {};
  /** @type {Record<string, ReturnType<typeof setTimeout>>} */
  const typing = {};
  /** What a pending pause will apply, so closing the panel does not lose typed text. @type {Record<string, () => void>} */
  const pending = {};
  /**
   * Applies `run` after a pause in typing, or at once when the panel closes first.
   * @param {string} key
   * @param {() => void} run
   */
  const afterTyping = (key, run) => {
    clearTimeout(typing[key]);
    pending[key] = run;
    typing[key] = setTimeout(() => {
      delete pending[key];
      run();
    }, TYPING_MS);
  };
  let destroyed = false;
  /** Choices collected while Ctrl is held. @type {Record<string, unknown[]> | null} */
  let staged = null;
  let first = true;
  const box = h("div", { class: `ct-facets${o.docked ? " ct-facets--docked" : ""}` });

  const studio = () => o.studio?.() ?? null;
  const sections = () => panelSections(o.schema, o.type, o.sections?.() ?? null, studio());
  const current = () => staged ?? o.state().facets ?? {};
  const isList = listKeys(o.schema, o.type);
  const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);

  /** What a section is counted by: dates always in periods, numbers only when the section has a band width. */
  const countable = (/** @type {Section} */ s) => {
    if (s.kind === "values") return {};
    if (s.kind === "date") return { bucket: s.spec.bucket ?? DATE_BUCKET };
    if (s.kind === "number" && s.spec.bucket) return { bucket: s.spec.bucket };
    return null;
  };

  /** The newest request per section: a late answer for an older filter must not overwrite newer counts. @type {Record<string, number>} */
  const asked = {};
  /**
   * Counts sections: each request holds at most MAX_BATCH of them, and its base filter holds every tick outside the
   * request (closed sections, text, ranges without bands, the other requests' sections, keys from a shared link), so
   * every count sees all other ticks. The server leaves a section's own `selection` out of its count (ADR-0048).
   * @param {Section[]} [only] the sections to count; all open countable ones by default
   */
  const load = async (only) => {
    // The counts' filter may have changed (a tick, the advanced builder): the live signal follows its paths.
    watch();
    const open = (only ?? sections()).filter((s) => opened[s.key] && countable(s));
    if (!open.length) return;
    const tickets = Object.fromEntries(open.map((s) => [s.key, (asked[s.key] = (asked[s.key] ?? 0) + 1)]));
    const fresh = (/** @type {Section} */ s) => tickets[s.key] === asked[s.key] && !destroyed;
    const ticks = current();
    const { facets: _facets, ...rest } = o.state();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    /** @param {Section[]} part */
    const request = (part) => {
      const inPart = new Set(part.map((s) => s.key));
      const others = Object.fromEntries(Object.entries(ticks).filter(([k]) => !inPart.has(k)));
      const filter = viewFilter({ ...rest, facets: others }, o.projectId, o.extra, isList);
      const body = {
        type: o.type.key,
        ...(filter ? { filter } : {}),
        timeZone,
        sections: part.map((s) => {
          const selection = ticks[s.key]?.length ? facetCondition(s.key, ticks[s.key] ?? [], s.list) : null;
          return { key: s.key, field: s.key, ...countable(s), ...(selection ? { selection } : {}) };
        }),
      };
      return /** @type {Promise<{ sections: Record<string, { groups: { value: unknown, count: number }[], truncated: boolean }> }>} */ (api("POST", "/group-counts", body));
    };
    /** @param {Section[]} part */
    const count = async (part) => {
      try {
        const res = await request(part);
        for (const s of part) {
          if (!fresh(s)) continue;
          delete failed[s.key];
          const one = res.sections[s.key];
          if (one) options[s.key] = { groups: one.groups, truncated: Boolean(one.truncated) };
        }
      } catch (e) {
        // One section the server refuses must not hide the others' counts: a failed request is asked again one
        // section at a time, and only the sections that fail on their own show the error.
        if (part.length > 1) {
          await Promise.all(part.map((s) => count([s])));
          return;
        }
        for (const s of part) if (fresh(s)) failed[s.key] = t(errorMessageKey(e));
      }
    };
    const parts = [];
    for (let i = 0; i < open.length; i += MAX_BATCH) parts.push(open.slice(i, i + MAX_BATCH));
    await Promise.all(parts.map(count));
    if (!destroyed) draw();
  };
  /**
   * The panel's own live signal (ADR-0048): a subscription to an empty view that asks for `aggregates_stale`
   * (`watchSpec`), so any change the counts depend on, in the grid's view or not, re-counts the open sections. It lives
   * as long as the panel and follows its sections and the filter the counts run under; the grid's own view is never
   * touched. Every `view` it gets (the first, and after a reconnect or a catch-up the server gave up on) re-counts too,
   * so nothing written meanwhile is missed. If the server refuses its paths, it falls back to watching the type alone.
   */
  /** @type {(() => void) | null} */
  let unwatch = null;
  let watched = "";
  let typeOnly = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let staleTimer;
  let staleAgain = false;
  /** Re-counts at once, then at most once per STALE_MS while signals keep coming (rule 5). */
  const stale = () => {
    if (destroyed) return;
    if (staleTimer !== undefined) {
      staleAgain = true;
      return;
    }
    reload();
    staleTimer = setTimeout(function tick() {
      staleTimer = undefined;
      if (staleAgain && !destroyed) {
        staleAgain = false;
        reload();
        staleTimer = setTimeout(tick, STALE_MS);
      }
    }, STALE_MS);
  };
  const watch = () => {
    if (destroyed) return;
    const spec = watchSpec(o.type.key, sections().map((s) => s.key), viewFilter(o.state(), o.projectId, o.extra, isList), typeOnly, o.type.fields.filter((f) => f.computed).map((f) => f.key));
    const key = JSON.stringify(spec);
    if (unwatch && key === watched) return;
    unwatch?.();
    watched = key;
    let first = true;
    unwatch = realtime.subscribe(spec, (msg) => {
      if (msg.t === "aggregates_stale") stale();
      else if (msg.t === "view") {
        // The first view only confirms the subscription after the first count; later ones follow a gap.
        if (!first) stale();
        first = false;
      } else if (msg.t === "error" && !typeOnly) {
        // A path the server refuses (a field hidden since): keep the signal for the type itself.
        typeOnly = true;
        unwatch?.();
        unwatch = null;
        watch();
      }
    });
  };

  /** After the filter or the data changed: counts load again (closed sections when opened). */
  const reload = () => {
    for (const s of sections()) if (!opened[s.key]) delete options[s.key];
    void load();
  };

  /**
   * Drops typing not applied yet, for one section or all: a clear or a removed section must not get it back.
   * @param {string} [key]
   */
  const cancelTyping = (key) => {
    for (const k of key === undefined ? Object.keys(pending) : [key]) {
      clearTimeout(typing[k]);
      delete pending[k];
    }
  };

  /**
   * @param {string} key
   * @param {unknown[]} next
   * @param {{ ctrl?: boolean }} [how]
   */
  const setTicks = (key, next, how = {}) => {
    const facets = { ...current(), [key]: next };
    if (!next.length) delete facets[key];
    if (how.ctrl) {
      staged = facets;
      draw();
      return;
    }
    staged = null;
    o.update({ ...o.state(), facets });
    reload();
    draw();
  };
  const toggle = (/** @type {Section} */ s, /** @type {unknown} */ value, /** @type {MouseEvent} */ e) => {
    const chosen = current()[s.key] ?? [];
    const next = chosen.some((v) => same(v, value)) ? chosen.filter((v) => !same(v, value)) : [...chosen, value];
    setTicks(s.key, next, { ctrl: e.ctrlKey || e.metaKey });
  };
  const applyStaged = (/** @type {KeyboardEvent} */ e) => {
    if ((e.key === "Control" || e.key === "Meta") && staged) {
      const facets = staged;
      staged = null;
      o.update({ ...o.state(), facets });
      reload();
      draw();
    }
  };
  /**
   * Ticks of sections that are no longer shown go with them: nothing may filter the grid without being shown.
   * @param {Set<string>} kept
   */
  const dropHidden = (kept) => {
    const facets = o.state().facets ?? {};
    const left = Object.fromEntries(Object.entries(facets).filter(([k]) => kept.has(k)));
    if (Object.keys(left).length === Object.keys(facets).length) return;
    o.update({ ...o.state(), facets: left });
  };
  /** The list a change starts from: the person's own, or else the sections shown (studio list or ranking). */
  const startList = () => o.sections?.() ?? sections().map((x) => x.spec);
  const removeSection = (/** @type {Section} */ s) => {
    cancelTyping(s.key);
    o.setSections?.(changeSections(o.type, startList(), studio(), { remove: s.key }));
    watch();
    dropHidden(new Set(sections().map((x) => x.key)));
    reload();
    draw();
  };
  const resetSections = () => {
    o.setSections?.(null);
    watch();
    // The defaults as shown, the ranking when the studio's list resolves to nothing here.
    dropHidden(new Set(sections().map((x) => x.key)));
    reload();
    draw();
  };
  /** @param {SectionSpec} spec */
  const addSection = (spec) => {
    o.setSections?.(changeSections(o.type, startList(), studio(), { add: spec }));
    watch();
    opened[spec.field] = true;
    const added = sections().find((x) => x.key === spec.field);
    if (added) void load([added]);
    draw();
  };

  /**
   * The nested field picker for a new section: the type's fields, and through single links the linked types'
   * fields, hop by hop (ADR-0048 paths). Fields already shown and fields that cannot be sections are left out.
   * @param {EntityType} type
   * @param {string} prefix
   * @param {number} hops
   * @returns {import("../../ui/popover.js").MenuItem[]}
   */
  const pickerItems = (type, prefix, hops) => {
    const shown = new Set(sections().map((s) => s.key));
    /** @type {import("../../ui/popover.js").MenuItem[]} */
    const items = [];
    for (const c of pathChoices(o.schema, type, prefix, hops)) {
      const usable = sectionKind(c.field) !== null && !shown.has(c.path);
      if (usable) items.push({ label: c.label, onSelect: () => addSection({ field: c.path }) });
      for (const n of c.next ?? []) {
        const name = (c.next?.length ?? 0) > 1 ? `${c.label}${PATH_SEPARATOR}${n.type.label}` : c.label;
        items.push({ label: `${name}${PATH_SEPARATOR}…`, submenu: () => pickerItems(n.type, n.path, hops + 1) });
      }
    }
    return items.length ? items : [{ label: t("filter.nothingToAdd"), disabled: true }];
  };
  const openAdd = (/** @type {Element} */ anchor) => {
    openMenu({
      anchor,
      items: [...pickerItems(o.type, "", 0), ...(o.sections?.() ? [{ separator: true }, { label: t("filter.resetSections"), onSelect: resetSections }] : [])],
    });
  };

  /**
   * An input kept across redraws, so focus and caret stay while counts refresh.
   * @param {string} id
   * @param {Record<string, any>} attrs
   */
  const input = (id, attrs) => (inputs[id] ??= /** @type {HTMLInputElement} */ (h("input", attrs)));

  /** @param {Section} s */
  const valueList = (s) => {
    const chosen = current()[s.key] ?? [];
    if (failed[s.key]) return [h("p", { class: "ct-form__error ct-facets__loading" }, failed[s.key])];
    const got = options[s.key];
    if (!got) return [h("p", { class: "ct-muted ct-facets__loading" }, t("app.loading"))];
    /** @type {{ value: unknown, label: string, count: number }[]} */
    const named = got.groups.map((g) => {
      // Periods and bands stand for ranges: what is ticked is the range, not the group's first value.
      // An empty group is "no value" (null) in every kind, the same value the "(none)" tick of a value list has.
      const value = s.kind === "values" || g.value === null ? g.value : bucketRange(g.value, /** @type {any} */ (countable(s)?.bucket), s.field.type);
      return { value, label: s.kind === "values" ? facetLabel(o.schema, s.field, g.value) : periodLabel(s, g.value), count: g.count };
    });
    // A chosen value stays listed even when other filters leave it with nothing (presets and typed ranges have their own controls).
    for (const v of chosen) {
      // Presets, typed ranges and search texts have their own controls; only listed values come back here.
      const ownControl = Boolean(v) && typeof v === "object" && ("preset" in /** @type {object} */ (v) || "custom" in /** @type {object} */ (v) || "contains" in /** @type {object} */ (v));
      if (!ownControl && !named.some((x) => same(x.value, v))) named.push({ value: v, label: facetLabel(o.schema, s.field, v), count: 0 });
    }
    const query = (searches[s.key] ?? "").trim().toLowerCase();
    const shown = query ? named.filter((x) => x.label.toLowerCase().includes(query)) : named;
    const limit = query ? shown.length : (limits[s.key] ?? PAGE);
    // Shown from SEARCH_FROM values, and while it holds text, so a search is never left filtering out of sight.
    const search =
      named.length >= SEARCH_FROM || query
        ? input(`search:${s.key}`, {
            class: "ct-input ct-facets__search",
            type: "search",
            placeholder: t("filter.searchValues"),
            "aria-label": t("filter.searchIn", { field: s.label }),
            oninput: (/** @type {Event} */ e) => {
              searches[s.key] = /** @type {HTMLInputElement} */ (e.target).value;
              draw();
            },
          })
        : null;
    return [
      search,
      ...shown.slice(0, limit).map((x) => {
        const on = chosen.some((v) => same(v, x.value));
        const item = checkItem({ checked: on, label: x.label, badge: String(x.count), onclick: (e) => toggle(s, x.value, e) });
        // Nothing left with the other sections applied: shown, but greyed.
        if (x.count === 0 && !on) item.classList.add("ct-check-item--empty");
        return item;
      }),
      query && !shown.length ? h("p", { class: "ct-muted ct-facets__loading" }, t("grid.empty")) : null,
      shown.length > limit
        ? h(
            "button",
            {
              type: "button",
              class: "ct-link-button ct-facets__more",
              onclick: () => {
                limits[s.key] = limit + PAGE;
                draw();
              },
            },
            icon("plus", { size: 12 }),
            t("filter.showMore", { count: shown.length - limit }),
          )
        : null,
      got.truncated ? h("p", { class: "ct-muted ct-facets__loading" }, t("filter.truncated")) : null,
    ];
  };

  /**
   * A period's or band's label: "Week of Dec 7, 2026", "Dec 2026", "10 – 15".
   * @param {Section} s
   * @param {unknown} value
   */
  const periodLabel = (s, value) => {
    if (value === null || value === undefined) return t("filter.noValue");
    const bucket = countable(s)?.bucket;
    if (bucket && typeof bucket === "object") return t("filter.rangeBoth", { from: formatValue(s.field, value), to: formatValue(s.field, Number(value) + bucket.width) });
    const date = /** @type {any} */ ({ ...s.field, type: "date" });
    if (bucket === "week") return t("filter.weekOf", { date: formatValue(date, value) });
    if (bucket === "month" || bucket === "year") {
      const d = new Date(`${String(value).slice(0, 10)}T00:00:00Z`);
      return new Intl.DateTimeFormat(undefined, bucket === "month" ? { month: "short", year: "numeric", timeZone: "UTC" } : { year: "numeric", timeZone: "UTC" }).format(d);
    }
    return formatValue(date, value);
  };

  /**
   * The typed range of a date or number section: two inputs, applied after a pause; it is one value among the
   * section's ticks, marked `custom`.
   * @param {Section} s
   */
  const rangeInputs = (s) => {
    const chosen = current()[s.key] ?? [];
    const custom = /** @type {{ range: { gte?: unknown, lte?: unknown, lt?: unknown } } | undefined} */ (chosen.find((v) => v && typeof v === "object" && "custom" in v));
    const kind = s.kind === "date" ? (s.field.type === "datetime" ? "datetime-local" : "date") : "number";
    const apply = () => {
      afterTyping(s.key, () => {
        const read = (/** @type {HTMLInputElement} */ el) => (el.value === "" ? undefined : kind === "number" ? Number(el.value) : kind === "datetime-local" ? new Date(el.value).toISOString() : el.value);
        const gte = read(from);
        const lte = read(to);
        const others = (current()[s.key] ?? []).filter((v) => !(v && typeof v === "object" && "custom" in v));
        // A date-time "to" names a minute: the whole minute counts, so the bound is the next minute, exclusive.
        const end = lte !== undefined && kind === "datetime-local" ? { lt: new Date(new Date(String(lte)).getTime() + 60000).toISOString() } : lte !== undefined ? { lte } : {};
        const range = { ...(gte !== undefined ? { gte } : {}), ...end };
        setTicks(s.key, Object.keys(range).length ? [...others, { range, custom: true }] : others);
      });
    };
    const from = input(`from:${s.key}`, { class: "ct-input ct-facets__range-input", type: kind, "aria-label": t("filter.rangeStart", { field: s.label }), oninput: apply });
    const to = input(`to:${s.key}`, { class: "ct-input ct-facets__range-input", type: kind, "aria-label": t("filter.rangeEnd", { field: s.label }), oninput: apply });
    // Show what is applied, unless the person is typing in it.
    // A date-time input shows local time; the stored value is an instant.
    const shownValue = (/** @type {unknown} */ v) => (v === undefined || v === null ? "" : kind === "datetime-local" ? localInput(String(v)) : String(v));
    // Show what is applied, unless the person is typing in it or typed something not applied yet.
    if (document.activeElement !== from && !pending[s.key]) from.value = shownValue(custom?.range.gte);
    if (document.activeElement !== to && !pending[s.key]) to.value = shownValue(custom?.range.lte ?? (kind === "datetime-local" && custom?.range.lt ? new Date(new Date(String(custom.range.lt)).getTime() - 60000).toISOString() : undefined));
    return h("div", { class: "ct-facets__range" }, from, h("span", { class: "ct-muted", "aria-hidden": "true" }, t("filter.rangeSeparator")), to);
  };

  /** @param {Section} s */
  const sectionBody = (s) => {
    if (s.kind === "text") {
      const chosen = current()[s.key] ?? [];
      const text = /** @type {{ contains?: string } | undefined} */ (chosen[0])?.contains ?? "";
      const box = input(`text:${s.key}`, {
        class: "ct-input ct-facets__search",
        type: "search",
        placeholder: t("filter.containsPlaceholder"),
        "aria-label": t("filter.containsIn", { field: s.label }),
        oninput: () => afterTyping(s.key, () => setTicks(s.key, box.value.trim() ? [{ contains: box.value.trim() }] : [])),
      });
      if (document.activeElement !== box && !pending[s.key]) box.value = text;
      return [box];
    }
    if (s.kind === "values") return valueList(s);
    const chosen = current()[s.key] ?? [];
    return [
      // Date presets: OR-ed with the section's other ticks, like any value.
      ...(s.kind === "date"
        ? DATE_PRESETS.map((p) => {
            const value = { preset: p };
            return checkItem({ checked: chosen.some((v) => same(v, value)), label: t(`filter.preset.${p}`), onclick: (e) => toggle(s, value, e) });
          })
        : []),
      rangeInputs(s),
      ...(countable(s) ? [h("div", { class: "ct-facets__periods" }, valueList(s))] : []),
    ];
  };

  const draw = () => {
    if (destroyed) return;
    // Whatever had the focus inside the panel gets it back after the redraw (inputs are kept, not rebuilt).
    const focused = box.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    const state = o.state();
    const any = activeFilterCount(state) > 0;
    const list = sections();
    if (first) {
      // The first two sections, and any with ticks, start open.
      list.forEach((s, i) => (opened[s.key] ??= i < 2 || Boolean(state.facets?.[s.key]?.length)));
      first = false;
      void load();
    }
    const conditions = countConditions(state.filter);
    render(
      box,
      h(
        "div",
        { class: "ct-facets__head" },
        h("h2", { class: "ct-facets__title" }, staged ? t("filter.releaseCtrl") : t("grid.filter")),
        any
          ? h(
              "button",
              {
                type: "button",
                class: "ct-link-button",
                onclick: () => {
                  staged = null;
                  cancelTyping();
                  o.update(clearedFilters(o.state()));
                  reload();
                  draw();
                },
              },
              t("filter.clearAll"),
            )
          : null,
        o.onClose ? iconButton({ icon: "x", label: t("filter.closePanel"), onclick: () => o.onClose?.() }) : null,
      ),
      h(
        "div",
        { class: "ct-facets__sections" },
        list.map((s) => {
          const section = accordion({
            title: s.label,
            open: Boolean(opened[s.key]),
            count: (current()[s.key] ?? []).length,
            onToggle: () => {
              opened[s.key] = !opened[s.key];
              // Only the section just opened is counted; the others' counts are current.
              if (opened[s.key] && !options[s.key] && countable(s)) void load([s]);
              draw();
            },
            body: () => /** @type {Node[]} */ ([sectionBody(s)].flat().filter(Boolean)),
          });
          if (o.setSections) {
            const remove = iconButton({ icon: "x", label: t("filter.removeSection", { field: s.label }), class: "ct-facets__remove", onclick: () => removeSection(s) });
            section.querySelector(".ct-accordion__head")?.after(remove);
            section.classList.add("ct-facets__section");
          }
          return section;
        }),
        list.length ? null : h("p", { class: "ct-muted ct-facets__loading" }, t("filter.noSections")),
      ),
      o.setSections
        ? h(
            "button",
            { type: "button", class: "ct-link-button ct-facets__add", "aria-haspopup": "menu", onclick: (e) => openAdd(/** @type {Element} */ (e.currentTarget)) },
            icon("plus", { size: 12 }),
            t("filter.addSection"),
          )
        : null,
      h(
        "button",
        {
          type: "button",
          class: `ct-button ct-facets__advanced${conditions ? " ct-facets__advanced--on" : ""}`,
          onclick: async () => {
            o.beforeDialog?.();
            const filter = await editFilter({ schema: o.schema, type: o.type, filter: o.state().filter });
            if (filter === undefined) return;
            o.update({ ...o.state(), filter });
            if (destroyed) return;
            reload();
            draw();
          },
        },
        icon("sliders"),
        conditions ? t("filter.advancedCount", { count: conditions }) : t("filter.advanced"),
      ),
    );
    if (focused && focused.isConnected && document.activeElement !== focused) focused.focus();
  };

  window.addEventListener("keyup", applyStaged);
  links.addEventListener(NAMES_EVENT, draw);
  // Subscribe before the first count, so a change written in between is still signalled.
  watch();
  draw();
  return {
    el: box,
    refresh: () => {
      // The filter was changed from outside (cleared from the button's menu): ticks collected with Ctrl and typing
      // not applied yet are void.
      staged = null;
      cancelTyping();
      reload();
      draw();
    },
    /** @param {boolean} [apply] false when the page is going away: Ctrl-collected ticks are dropped, not applied */
    destroy: (apply = true) => {
      window.removeEventListener("keyup", applyStaged);
      links.removeEventListener(NAMES_EVENT, draw);
      for (const timer of Object.values(typing)) clearTimeout(timer);
      clearTimeout(staleTimer);
      unwatch?.();
      unwatch = null;
      // Typed text not applied yet is applied now, unless the page is going away.
      if (apply) for (const run of Object.values(pending)) run();
      destroyed = true;
      const collected = staged;
      staged = null;
      if (apply && collected) o.update({ ...o.state(), facets: collected });
    },
  };
}

/** A press this long on a touch screen opens the Filter button's menu, as a right-click does with a mouse. */
const LONG_PRESS = 500;

/**
 * The Filter button's own menu (the owner's choice, instead of chips over the grid): "Clear all filters" and the
 * advanced builder. Right-click opens it; on a touch screen a long press does, and the tap that ends it is not a click.
 * @param {HTMLElement} button
 * @param {{ schema: Schema, type: EntityType, state: () => GridState, update: (state: GridState) => void }} o
 */
export function filterButtonMenu(button, o) {
  const open = (/** @type {{ x: number, y: number }} */ point) => {
    const state = o.state();
    const conditions = countConditions(state.filter);
    openMenu({
      point,
      items: [
        {
          label: t("filter.clearAllFilters"),
          icon: "x",
          disabled: activeFilterCount(state) === 0,
          onSelect: () => o.update(clearedFilters(o.state())),
        },
        {
          label: conditions ? t("filter.advancedCount", { count: conditions }) : t("filter.advanced"),
          icon: "sliders",
          onSelect: async () => {
            const filter = await editFilter({ schema: o.schema, type: o.type, filter: o.state().filter });
            if (filter !== undefined) o.update({ ...o.state(), filter });
          },
        },
      ],
    });
  };
  button.setAttribute("aria-description", t("filter.buttonMenuHint"));
  button.classList.add("ct-tool--menu");
  const below = () => {
    const r = button.getBoundingClientRect();
    return { x: r.left, y: r.bottom };
  };
  /** The last press's pointer: a touch long press is handled by the timer below, not by the browser's contextmenu. */
  let lastPointer = "mouse";
  button.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (lastPointer !== "mouse") return;
    // A keyboard-fired contextmenu has no useful position: the menu opens under the button.
    open(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : below());
  });
  button.addEventListener("keydown", (e) => {
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      lastPointer = "mouse";
      open(below());
    }
  });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let pressed = false;
  /** @type {{ x: number, y: number } | null} */
  let start = null;
  button.addEventListener("pointerdown", (e) => {
    lastPointer = e.pointerType;
    if (e.pointerType === "mouse") return;
    pressed = false;
    start = { x: e.clientX, y: e.clientY };
    const at = start;
    timer = setTimeout(() => {
      pressed = true;
      open(at);
    }, LONG_PRESS);
  });
  // A finger that moves is scrolling, not holding.
  button.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) clearTimeout(timer);
  });
  const cancel = () => {
    clearTimeout(timer);
    start = null;
    // The click that ends a long press comes right after; later clicks (the keyboard's included) are real.
    if (pressed) setTimeout(() => (pressed = false), 400);
  };
  button.addEventListener("pointerup", cancel);
  button.addEventListener("pointercancel", cancel);
  button.addEventListener("pointerleave", cancel);
  // The click that ends a long press only opened the menu.
  button.addEventListener(
    "click",
    (e) => {
      if (!pressed) return;
      pressed = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
}

/**
 * Opens the panel under the Filter button (phones, and pages without a docked panel).
 * @param {FacetOptions & { anchor: HTMLElement }} o
 */
export function openFacets(o) {
  /** @type {import("../../ui/popover.js").PopoverHandle | null} */
  let handle = null;
  const facets = createFacets({ ...o, beforeDialog: () => handle?.close() });
  handle = openPopover({
    anchor: o.anchor,
    align: "end",
    className: "ct-pop--facets",
    content: facets.el,
    onClose: () => facets.destroy(),
  });
  if (!handle) facets.destroy();
}
