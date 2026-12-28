// The Filters panel (ADR-0034, plan F1, ADR-0048): sections with counts, compiled to the one filter language, and the
// full filter builder behind them. On a desktop it is docked on the right of the page, in the inspector's place; on a
// phone it opens from the Filter button. Holding Ctrl collects several choices and applies them when Ctrl is
// released, so a big view is not filtered again after every tick.
// Rules: values ticked in one section combine with OR, sections combine with AND, and AND with the advanced filter.
// A section's counts leave out its own ticks, so the other values stay countable. All open sections are counted in
// one request (the batch form of /api/group-counts).
// Section kinds: values (choices, links, lists, through link paths too), dates (presets, periods with counts, a
// range), numbers (bands with counts when the section has a bucket, a range), text ("contains") and trees (ADR-0094:
// Episode > Sequence > Shot, each node ticked like a value, children counted when the node is opened).

import { locale, t } from "../../i18n/index.js";
import { api, errorMessageKey } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { PATH_SEPARATOR, pathChoices, resolvePath } from "../../lib/field-paths.js";
import { isTreeTick, treeNodeCondition } from "/shared/filter/tree.ts";
import { DATE_PRESETS, LIST_TYPES, TREE_SEPARATOR_LABEL, bucketRange, changeSections, panelSections, sectionKind, sectionPaths, treeKey, treeLeaves, treeParents, watchSpec } from "../../lib/filter-panel.js";
import { durationText, readDuration } from "../../lib/duration.js";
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
/** Nodes of one tree level shown before "Show more". */
const TREE_PAGE = 50;
/** Open nodes of one tree whose children are counted (the rest of a request's room goes to the tree's top level). */
const TREE_OPEN = MAX_BATCH - 1;
/** Levels a tree built in the picker may have, the leaf included (the server's limit, ADR-0094). */
const TREE_LEVELS = 4;

/**
 * A tree node's id within its tree: its level and value.
 * @param {number} level
 * @param {unknown} value
 */
const nodeId = (level, value) => `${level}:${JSON.stringify(value ?? null)}`;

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
  /** Open tree nodes per tree section (ADR-0094), by node id, with their parent's id. @type {Record<string, Map<string, { level: number, value: unknown, parent: string }>>} */
  const expanded = {};
  /** Counts of the children of open tree nodes, per tree section and node id. @type {Record<string, Record<string, { groups: { value: unknown, count: number }[], truncated: boolean }>>} */
  const kids = {};
  /** The tree node that takes the focus (roving tabindex), per tree section. @type {Record<string, string>} */
  const treeFocus = {};
  /** Open nodes whose children have been loading long enough to say so. @type {Set<string>} */
  const slow = new Set();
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
    if (s.kind === "values" || s.kind === "tree") return {};
    if (s.kind === "date") return { bucket: s.spec.bucket ?? DATE_BUCKET };
    if (s.kind === "number" && s.spec.bucket) return { bucket: s.spec.bucket };
    return null;
  };

  /**
   * The open nodes of a tree whose children are counted: those shown, every node above them open too, walked from
   * the counts already known; at most TREE_OPEN, top first.
   * @param {Section} s
   * @returns {{ id: string, level: number, value: unknown }[]}
   */
  const openNodes = (s) => {
    const open = expanded[s.key];
    const tree = s.tree;
    if (!open?.size || !tree) return [];
    /** @type {{ id: string, level: number, value: unknown }[]} */
    const out = [];
    const walk = (/** @type {{ value: unknown }[]} */ groups, /** @type {number} */ level) => {
      if (level >= tree.fields.length - 1) return;
      for (const g of groups) {
        const id = nodeId(level, g.value);
        if (!open.has(id) || out.length >= TREE_OPEN) continue;
        out.push({ id, level, value: g.value });
        walk(kids[s.key]?.[id]?.groups ?? [], level + 1);
      }
    };
    walk(options[s.key]?.groups ?? [], 0);
    return out;
  };

  /**
   * What one section sends to /group-counts (ADR-0048): itself, or for a tree (ADR-0094) its top level and one piece
   * per open node, all in one group so the tree's own ticks are left out of each of them.
   * @param {Section} s
   * @param {Record<string, unknown[]>} ticks
   * @returns {Record<string, unknown>[]}
   */
  const pieces = (s, ticks) => {
    const selection = ticks[s.key]?.length ? facetCondition(s.key, ticks[s.key] ?? [], s.list) : null;
    const tree = s.tree;
    if (!tree) return [{ key: s.key, field: s.key, ...countable(s), ...(selection ? { selection } : {}) }];
    return [
      { key: s.key, field: tree.fields[0], group: s.key, ...(tree.scope ? { within: tree.scope } : {}), ...(selection ? { selection } : {}) },
      ...openNodes(s).map((n) => ({ key: `${s.key}#${n.id}`, field: tree.fields[n.level + 1], group: s.key, within: treeNodeCondition(tree, n.level, n.value) })),
    ];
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
    /** Trees with open nodes this round did not count. @type {Set<Section>} */
    const again = new Set();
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
        sections: part.flatMap((s) => pieces(s, ticks)),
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
          // A tree's open nodes: the children counted now replace the ones before (nodes no longer shown are dropped).
          if (s.tree) {
            /** @type {Record<string, { groups: { value: unknown, count: number }[], truncated: boolean }>} */
            const mine = {};
            for (const id of openNodes(s).map((n) => n.id)) {
              const r = res.sections[`${s.key}#${id}`];
              if (r) mine[id] = { groups: r.groups, truncated: Boolean(r.truncated) };
            }
            kids[s.key] = mine;
            // An open node that came back with these counts (it had none under the filter before) was not asked
            // for: its children are counted now, rather than drawn open with nothing under it.
            if (openNodes(s).some((n) => !mine[n.id])) again.add(s);
          }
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
    // A request holds at most MAX_BATCH pieces; a tree's pieces stay in one request, so its own ticks are left out
    // of all of them and applied to the request's other sections.
    /** @type {Section[][]} */
    const parts = [];
    let room = 0;
    for (const s of open) {
      const size = s.tree ? 1 + openNodes(s).length : 1;
      if (!parts.length || room < size) {
        parts.push([]);
        room = MAX_BATCH;
      }
      /** @type {Section[]} */ (parts[parts.length - 1]).push(s);
      room -= size;
    }
    await Promise.all(parts.map(count));
    if (again.size && !destroyed) {
      void load([...again]);
      return;
    }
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
    const spec = watchSpec(o.type.key, sections().flatMap(sectionPaths), viewFilter(o.state(), o.projectId, o.extra, isList), typeOnly);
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
  /**
   * Trees (ADR-0094), built from the schema's links: a link of the page's type is the bottom level, then each level
   * above is a field of the record one level down (a link, a status, a choice), up to TREE_LEVELS levels.
   * @returns {import("../../ui/popover.js").MenuItem[]}
   */
  const treeItems = () => {
    const shown = new Set(sections().map((s) => s.key));
    /**
     * @param {string} leaf
     * @param {string[]} parents parent keys chosen so far, going up
     * @param {EntityType} type the type whose fields the next level up groups by
     * @param {string[]} labels level labels so far, the leaf first
     * @returns {import("../../ui/popover.js").MenuItem[]}
     */
    const above = (leaf, parents, type, labels) => {
      /** @type {import("../../ui/popover.js").MenuItem[]} */
      const items = [];
      for (const p of treeParents(o.schema, type)) {
        const key = treeKey(leaf, [...parents, p.key]);
        const name = [p.field.label, ...labels].join(TREE_SEPARATOR_LABEL);
        if (!shown.has(key)) items.push({ label: name, onSelect: () => addSection({ field: key }) });
        const next = p.next;
        if (next && parents.length + 2 < TREE_LEVELS) items.push({ label: `${name}${TREE_SEPARATOR_LABEL}…`, submenu: () => above(leaf, [...parents, p.key], next, [p.field.label, ...labels]) });
      }
      return items.length ? items : [{ label: t("filter.nothingToAdd"), disabled: true }];
    };
    const leaves = treeLeaves(o.schema, o.type);
    return leaves.length ? leaves.map((l) => ({ label: `${l.label}${PATH_SEPARATOR}…`, submenu: () => above(l.path, [], l.type, [l.type.label]) })) : [{ label: t("filter.noTrees"), disabled: true }];
  };
  const openAdd = (/** @type {Element} */ anchor) => {
    openMenu({
      anchor,
      items: [
        ...pickerItems(o.type, "", 0),
        { separator: true },
        { label: t("filter.addTree"), icon: "tree", submenu: treeItems },
        ...(o.sections?.() ? [{ separator: true }, { label: t("filter.resetSections"), onSelect: resetSections }] : []),
      ],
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
   * Opens or closes a tree node; an opened node's children are counted (the top level and the other open nodes come
   * from the server's counts cache, ADR-0048).
   * Closing a node closes the nodes under it too, so none is left open without its children counted. Past TREE_OPEN
   * open nodes, the one opened first that is not above the new one is closed, so every open node is counted.
   * @param {Section} s
   * @param {number} level
   * @param {unknown} value
   * @param {string} parent the parent's node id ("" at the top)
   */
  const toggleNode = (s, level, value, parent) => {
    const open = (expanded[s.key] ??= new Map());
    const id = nodeId(level, value);
    /** Whether `above` is `node` or one of its ancestors. */
    const under = (/** @type {string} */ node, /** @type {string} */ above) => {
      for (let at = node; at; at = open.get(at)?.parent ?? "") if (at === above) return true;
      return false;
    };
    // Collected before deleting: `under` follows the parent links that the deletes would cut.
    const close = (/** @type {string} */ top) => {
      for (const k of [...open.keys()].filter((k) => under(k, top))) open.delete(k);
    };
    if (open.has(id)) close(id);
    else {
      open.set(id, { level, value, parent });
      while (open.size > TREE_OPEN) {
        const oldest = [...open.keys()].find((k) => !under(id, k));
        if (oldest === undefined) break;
        close(oldest);
      }
      const wait = `${s.key}#${id}`;
      setTimeout(() => {
        if (destroyed || !expanded[s.key]?.has(id) || kids[s.key]?.[id]) return;
        slow.add(wait);
        draw();
      }, 300);
      void load([s]).then(() => slow.delete(wait));
    }
    treeFocus[s.key] = id;
    draw();
  };

  /**
   * A tree section (ADR-0094): its nodes as one flat list of tree items (`aria-level`), the top level first and each
   * open node's children under it, every node with its count and a tick like a value's. A node ticked while its
   * parent is not open (a saved view, a shared link) is listed above the tree, so no tick filters out of sight.
   * Keys: arrows move and open or close, Home / End, Space or Enter ticks (with Ctrl, collected), as in the
   * WAI-ARIA tree pattern.
   * @param {Section} s
   */
  const treeBody = (s) => {
    const tree = /** @type {NonNullable<Section["tree"]>} */ (s.tree);
    const levels = /** @type {NonNullable<Section["levels"]>} */ (s.levels);
    if (failed[s.key]) return [h("p", { class: "ct-form__error ct-facets__loading" }, failed[s.key])];
    const got = options[s.key];
    if (!got) return [h("p", { class: "ct-muted ct-facets__loading" }, t("app.loading"))];
    // Only ticks the tree can read (a damaged link may hold others): the same check its filter uses.
    const chosen = /** @type {{ level: number, value: unknown }[]} */ ((current()[s.key] ?? []).filter((v) => isTreeTick(tree, v)));
    const isOn = (/** @type {number} */ level, /** @type {unknown} */ value) => chosen.some((v) => v.level === level && same(v.value ?? null, value ?? null));
    const last = tree.fields.length - 1;
    const label = (/** @type {number} */ level, /** @type {unknown} */ value) => facetLabel(o.schema, /** @type {Field} */ (levels[level]?.field), value);
    /** Ticked nodes drawn in the tree. @type {Set<string>} */
    const drawn = new Set();
    /** @type {HTMLElement[]} */
    const rows = [];
    const open = expanded[s.key];
    const focusId = treeFocus[s.key];
    /**
     * @param {{ value: unknown, count: number }[]} groups
     * @param {number} level
     * @param {boolean} covered a node above is ticked: these records are already in
     * @param {boolean} truncated
     * @param {string} parent the parent's node id ("" at the top)
     */
    const walk = (groups, level, covered, truncated, parent) => {
      const pageKey = `${s.key}#${parent}`;
      const limit = limits[pageKey] ?? TREE_PAGE;
      groups.slice(0, limit).forEach((g, i) => {
        const id = nodeId(level, g.value);
        const leaf = level === last;
        const isOpen = !leaf && Boolean(open?.has(id));
        const on = isOn(level, g.value);
        if (on) drawn.add(id);
        const name = label(level, g.value);
        const row = h(
          "div",
          {
            class: `ct-tree__item${g.count === 0 && !on ? " ct-check-item--empty" : ""}${covered && !on ? " ct-tree__item--covered" : ""}`,
            role: "treeitem",
            "aria-level": level + 1,
            "aria-setsize": Math.min(groups.length, limit),
            "aria-posinset": i + 1,
            "aria-checked": String(on),
            "aria-expanded": leaf ? null : String(isOpen),
            "data-tree": s.key,
            "data-node": id,
            "data-parent": parent,
            tabindex: "-1",
            style: `--ct-tree-level:${level}`,
            onclick: (/** @type {Event} */ e) => {
              treeFocus[s.key] = id;
              toggle(s, { level, value: g.value ?? null }, /** @type {MouseEvent} */ (e));
            },
          },
          leaf
            ? h("span", { class: "ct-tree__toggle ct-tree__toggle--leaf", "aria-hidden": "true" })
            : h(
                "span",
                {
                  class: "ct-tree__toggle",
                  "aria-hidden": "true",
                  title: t(isOpen ? "filter.treeCollapse" : "filter.treeExpand", { name }),
                  onclick: (/** @type {Event} */ e) => {
                    e.stopPropagation();
                    toggleNode(s, level, g.value ?? null, parent);
                  },
                },
                icon("chevron-right", { class: isOpen ? "ct-tree__arrow ct-tree__arrow--open" : "ct-tree__arrow" }),
              ),
          icon(on || covered ? "checked" : "unchecked", { class: on ? "ct-check-item__box ct-check-item__box--on" : "ct-check-item__box" }),
          h("span", { class: "ct-check-item__label" }, name),
          h("span", { class: "ct-check-item__badge" }, String(g.count)),
        );
        rows.push(row);
        if (!isOpen) return;
        const k = kids[s.key]?.[id];
        if (k) walk(k.groups, level + 1, covered || on, k.truncated, id);
        // "Loading…" only once the wait is long enough to be seen (docs/ui-states.md rule 9).
        else if (slow.has(`${s.key}#${id}`)) rows.push(h("div", { class: "ct-muted ct-tree__note", style: `--ct-tree-level:${level + 1}` }, t("app.loading")));
      });
      if (groups.length > limit)
        rows.push(
          h(
            "button",
            {
              type: "button",
              class: "ct-link-button ct-facets__more ct-tree__note",
              style: `--ct-tree-level:${level}`,
              onclick: () => {
                limits[pageKey] = limit + TREE_PAGE;
                draw();
              },
            },
            icon("plus", { size: 12 }),
            t("filter.showMore", { count: groups.length - limit }),
          ),
        );
      if (truncated) rows.push(h("p", { class: "ct-muted ct-tree__note", style: `--ct-tree-level:${level}` }, t("filter.treeTruncated")));
    };
    walk(got.groups, 0, false, got.truncated, "");
    // The roving tab stop: the node last moved to, else the first.
    const stop = rows.find((r) => r.dataset.node === focusId) ?? rows.find((r) => r.dataset.node);
    stop?.setAttribute("tabindex", "0");
    const hidden = chosen.filter((v) => !drawn.has(nodeId(v.level, v.value)));
    return [
      hidden.length
        ? h(
            "div",
            { class: "ct-tree__hidden", role: "group", "aria-label": t("filter.treeSelected") },
            hidden.map((v) => checkItem({ checked: true, label: `${levels[v.level]?.label ?? ""}: ${label(v.level, v.value)}`, onclick: (e) => toggle(s, { level: v.level, value: v.value ?? null }, e) })),
          )
        : null,
      rows.length
        ? h("div", { class: "ct-tree", role: "tree", "aria-label": s.label, "aria-multiselectable": "true", onkeydown: (/** @type {Event} */ e) => treeKey_(s, /** @type {KeyboardEvent} */ (e)) }, rows)
        : h("p", { class: "ct-muted ct-facets__loading" }, t("grid.empty")),
    ];
  };

  /**
   * The tree's keys (WAI-ARIA tree pattern) on its flat list of items.
   * @param {Section} s
   * @param {KeyboardEvent} e
   */
  const treeKey_ = (s, e) => {
    const el = /** @type {HTMLElement | null} */ (e.target instanceof HTMLElement ? e.target.closest("[role=treeitem]") : null);
    const list = /** @type {HTMLElement} */ (e.currentTarget);
    if (!el) return;
    const items = /** @type {HTMLElement[]} */ ([...list.querySelectorAll("[role=treeitem]")]);
    const at = items.indexOf(el);
    const level = Number(el.getAttribute("aria-level"));
    const move = (/** @type {HTMLElement | undefined} */ to) => {
      if (!to) return;
      e.preventDefault();
      for (const x of items) x.setAttribute("tabindex", x === to ? "0" : "-1");
      treeFocus[s.key] = to.dataset.node ?? "";
      to.focus();
    };
    const node = () => {
      const id = el.dataset.node ?? "";
      const split = id.indexOf(":");
      return { level: Number(id.slice(0, split)), value: JSON.parse(id.slice(split + 1)) };
    };
    switch (e.key) {
      case "ArrowDown":
        return move(items[at + 1]);
      case "ArrowUp":
        return move(items[at - 1]);
      case "Home":
        return move(items[0]);
      case "End":
        return move(items[items.length - 1]);
      case "ArrowRight": {
        const state = el.getAttribute("aria-expanded");
        if (state === "false") {
          e.preventDefault();
          const n = node();
          return toggleNode(s, n.level, n.value, el.dataset.parent ?? "");
        }
        if (state === "true" && Number(items[at + 1]?.getAttribute("aria-level")) === level + 1) return move(items[at + 1]);
        return;
      }
      case "ArrowLeft": {
        if (el.getAttribute("aria-expanded") === "true") {
          e.preventDefault();
          const n = node();
          return toggleNode(s, n.level, n.value, el.dataset.parent ?? "");
        }
        for (let i = at - 1; i >= 0; i--) if (Number(items[i]?.getAttribute("aria-level")) === level - 1) return move(items[i]);
        return;
      }
      case " ":
      case "Enter": {
        e.preventDefault();
        const n = node();
        treeFocus[s.key] = el.dataset.node ?? "";
        // A keyboard tick with Ctrl held is collected like a click with Ctrl, and applied when Ctrl is released.
        return toggle(s, n, /** @type {MouseEvent} */ (/** @type {unknown} */ (e)));
      }
      default:
    }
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
      return new Intl.DateTimeFormat(locale(), bucket === "month" ? { month: "short", year: "numeric", timeZone: "UTC" } : { year: "numeric", timeZone: "UTC" }).format(d);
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
    // A duration range is typed as people write durations ("1h", "90m"; lib/duration.js), shown the same way.
    const duration = s.field.type === "duration";
    const kind = s.kind === "date" ? (s.field.type === "datetime" ? "datetime-local" : "date") : duration ? "text" : "number";
    const apply = () => {
      afterTyping(s.key, () => {
        const read = (/** @type {HTMLInputElement} */ el) =>
          el.value.trim() === "" ? undefined : duration ? (readDuration(el.value) ?? undefined) : kind === "number" ? Number(el.value) : kind === "datetime-local" ? new Date(el.value).toISOString() : el.value;
        const gte = read(from);
        const lte = read(to);
        const others = (current()[s.key] ?? []).filter((v) => !(v && typeof v === "object" && "custom" in v));
        // A date-time "to" names a minute: the whole minute counts, so the bound is the next minute, exclusive.
        const end = lte !== undefined && kind === "datetime-local" ? { lt: new Date(new Date(String(lte)).getTime() + 60000).toISOString() } : lte !== undefined ? { lte } : {};
        const range = { ...(gte !== undefined ? { gte } : {}), ...end };
        setTicks(s.key, Object.keys(range).length ? [...others, { range, custom: true }] : others);
      });
    };
    const hint = duration ? { placeholder: t("field.durationHint"), autocomplete: "off", spellcheck: "false" } : {};
    const from = input(`from:${s.key}`, { class: "ct-input ct-facets__range-input", type: kind, ...hint, "aria-label": t("filter.rangeStart", { field: s.label }), oninput: apply });
    const to = input(`to:${s.key}`, { class: "ct-input ct-facets__range-input", type: kind, ...hint, "aria-label": t("filter.rangeEnd", { field: s.label }), oninput: apply });
    // Show what is applied, unless the person is typing in it.
    // A date-time input shows local time; the stored value is an instant.
    const shownValue = (/** @type {unknown} */ v) => (v === undefined || v === null ? "" : kind === "datetime-local" ? localInput(String(v)) : duration ? durationText(v) : String(v));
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
    if (s.kind === "tree") return treeBody(s);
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
    // A tree item is drawn anew: it is found again by its tree and node.
    const focusedNode = focused?.dataset.node !== undefined ? { tree: focused.dataset.tree, node: focused.dataset.node } : null;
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
    else if (focusedNode) {
      const again = /** @type {HTMLElement[]} */ ([...box.querySelectorAll("[data-node]")]).find((x) => x.dataset.tree === focusedNode.tree && x.dataset.node === focusedNode.node);
      again?.focus();
    }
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
