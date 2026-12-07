// The Filters panel (ADR-0034, plan F1): sections of values with counts, compiled to the one filter language, and the
// full filter builder behind them. On a desktop it is docked on the right of the page, in the inspector's place; on a
// phone it opens from the Filter button. Holding Ctrl collects several choices and applies them when Ctrl is
// released, so a big view is not filtered again after every tick.
// Rules: values ticked in one section combine with OR, sections combine with AND, and AND with the advanced filter.
// A section's counts leave out its own ticks, so the other values stay countable.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { addableSections, changeSections, defaultSections, panelSections } from "../../lib/filter-panel.js";
import { clearedFilters, countConditions, viewFilter } from "../../lib/grid-state.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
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
 * @typedef {{ schema: Schema, type: EntityType, projectId: number | null, extra?: unknown, state: () => GridState,
 *   update: (state: GridState) => void, sections?: () => string[] | null, setSections?: (keys: string[] | null) => void,
 *   onClose?: () => void, docked?: boolean, beforeDialog?: () => void }} FacetOptions
 *   `beforeDialog`: called before the advanced filter dialog opens (the popover closes, so Escape reaches the dialog)
 *   `sections` / `setSections`: the person's section list (page config); without them the type's defaults are shown
 *   and cannot be changed. `onClose`: a close button in the head (the docked panel).
 */

/** Values shown before "Show more". */
const PAGE = 8;
/** A section gets a search box from this many values. */
const SEARCH_FROM = 9;

/**
 * Number of active filter parts: ticked sections and advanced conditions.
 * @param {GridState} state
 */
export function activeFilterCount(state) {
  return countConditions(state.filter) + Object.values(state.facets ?? {}).filter((v) => v.length).length;
}

/**
 * A value's label in a section: "(none)", a link's name, a choice's label, Yes / No.
 * @param {Schema} schema
 * @param {Field} f
 * @param {unknown} value
 */
export function facetLabel(schema, f, value) {
  if (value === null || value === undefined) return t("filter.noValue");
  if (f.type === "entity") return links.name(/** @type {{ type: string, id: number }} */ (value)) ?? "…";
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
  /** @type {Record<string, { value: unknown, count: number }[]>} */
  const options = {};
  /** @type {Record<string, boolean>} */
  const opened = {};
  /** @type {Record<string, number>} */
  const limits = {};
  /** @type {Record<string, string>} */
  const searches = {};
  /** Search boxes kept across redraws, so typing is never cut by a refresh. @type {Record<string, HTMLInputElement>} */
  const searchBoxes = {};
  let destroyed = false;
  /** Choices collected while Ctrl is held. @type {Record<string, unknown[]> | null} */
  let staged = null;
  let first = true;
  const box = h("div", { class: `ct-facets${o.docked ? " ct-facets--docked" : ""}` });

  const sections = () => panelSections(o.type, o.sections?.() ?? null);
  const current = () => staged ?? o.state().facets ?? {};
  const label = (/** @type {Field} */ f, /** @type {unknown} */ value) => facetLabel(o.schema, f, value);
  /** The newest request per field: a late answer for an older filter must not overwrite newer counts. @type {Record<string, number>} */
  const asked = {};
  const load = async (/** @type {Field} */ f) => {
    const ticket = (asked[f.key] = (asked[f.key] ?? 0) + 1);
    // Counts leave out this field's own choice, so the other values stay visible and countable.
    const { facets = {}, ...rest } = o.state();
    const { [f.key]: _own, ...others } = facets;
    const filter = viewFilter({ ...rest, facets: others }, o.projectId, o.extra);
    const { groups } = await api("POST", "/group-counts", { type: o.type.key, field: f.key, ...(filter ? { filter } : {}) });
    if (ticket !== asked[f.key] || destroyed) return;
    options[f.key] = /** @type {{ value: unknown, count: number }[]} */ (groups).map((g) => ({ value: g.value, count: g.count }));
    draw();
  };
  /**
   * After the filter or the data changed: open sections load again, closed ones when opened. The changed field's
   * own counts leave out its own choice, so they stay.
   * @param {string | null} changed
   */
  const reload = (changed) => {
    for (const f of sections()) {
      if (f.key === changed) continue;
      if (opened[f.key]) void load(f).catch(() => {});
      else {
        // Any answer still on its way is for the old filter.
        asked[f.key] = (asked[f.key] ?? 0) + 1;
        delete options[f.key];
      }
    }
  };
  const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);
  const toggle = (/** @type {Field} */ f, /** @type {unknown} */ value, /** @type {MouseEvent} */ e) => {
    const chosen = current()[f.key] ?? [];
    const next = chosen.some((v) => same(v, value)) ? chosen.filter((v) => !same(v, value)) : [...chosen, value];
    const facets = { ...current(), [f.key]: next };
    if (!next.length) delete facets[f.key];
    if (e.ctrlKey || e.metaKey) {
      staged = facets;
      draw();
      return;
    }
    staged = null;
    o.update({ ...o.state(), facets });
    reload(f.key);
    draw();
  };
  const applyStaged = (/** @type {KeyboardEvent} */ e) => {
    if ((e.key === "Control" || e.key === "Meta") && staged) {
      const facets = staged;
      staged = null;
      o.update({ ...o.state(), facets });
      reload(null);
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
    reload(null);
  };
  const removeSection = (/** @type {Field} */ f) => {
    o.setSections?.(changeSections(o.type, o.sections?.() ?? null, { remove: f.key }));
    dropHidden(new Set(sections().map((x) => x.key)));
    draw();
  };
  const resetSections = () => {
    o.setSections?.(null);
    dropHidden(new Set(defaultSections(o.type)));
    reload(null);
    draw();
  };
  const openAdd = (/** @type {Element} */ anchor) => {
    const fields = addableSections(o.type, o.sections?.() ?? null);
    openMenu({
      anchor,
      items: [
        ...(fields.length ? fields.map((f) => ({ label: f.label, onSelect: () => addSection(f) })) : [{ label: t("filter.nothingToAdd"), disabled: true }]),
        ...(o.sections?.() ? [{ separator: true }, { label: t("filter.resetSections"), onSelect: resetSections }] : []),
      ],
    });
  };
  const addSection = (/** @type {Field} */ f) => {
    o.setSections?.(changeSections(o.type, o.sections?.() ?? null, { add: f.key }));
    opened[f.key] = true;
    void load(f).catch(() => {});
    draw();
  };

  /**
   * The section's search box: one element per section, moved into each redraw, so focus and caret stay.
   * @param {Field} f
   */
  const searchBox = (f) =>
    (searchBoxes[f.key] ??= /** @type {HTMLInputElement} */ (
      h("input", {
        class: "ct-input ct-facets__search",
        type: "search",
        placeholder: t("filter.searchValues"),
        "aria-label": t("filter.searchIn", { field: f.label }),
        oninput: (e) => {
          searches[f.key] = /** @type {HTMLInputElement} */ (e.target).value;
          draw();
        },
      })
    ));

  /** @param {Field} f */
  const sectionBody = (f) => {
    const chosen = current()[f.key] ?? [];
    const list = options[f.key];
    if (!list) return h("p", { class: "ct-muted ct-facets__loading" }, t("app.loading"));
    const named = list.map((x) => ({ ...x, label: label(f, x.value) }));
    // A chosen value stays listed even when other filters leave it with nothing.
    for (const v of chosen) if (!named.some((x) => same(x.value, v))) named.push({ value: v, label: label(f, v), count: 0 });
    const query = (searches[f.key] ?? "").trim().toLowerCase();
    const shown = query ? named.filter((x) => x.label.toLowerCase().includes(query)) : named;
    const limit = query ? shown.length : (limits[f.key] ?? PAGE);
    // Shown from SEARCH_FROM values, and while it holds text, so a search is never left filtering out of sight.
    const search = named.length >= SEARCH_FROM || query ? searchBox(f) : null;
    if (search && search.value !== (searches[f.key] ?? "")) search.value = searches[f.key] ?? "";
    return [
      search,
      ...shown.slice(0, limit).map((x) => {
        const on = chosen.some((v) => same(v, x.value));
        const item = checkItem({ checked: on, label: x.label, badge: String(x.count), onclick: (e) => toggle(f, x.value, e) });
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
                limits[f.key] = limit + PAGE;
                draw();
              },
            },
            icon("plus", { size: 12 }),
            t("filter.showMore", { count: shown.length - limit }),
          )
        : null,
    ];
  };

  const draw = () => {
    if (destroyed) return;
    // Whatever had the focus inside the panel gets it back after the redraw (a search box is kept, not rebuilt).
    const focused = box.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    const state = o.state();
    const any = activeFilterCount(state) > 0;
    const fields = sections();
    if (first) {
      // The first two sections, and any with ticks, start open.
      fields.forEach((f, i) => (opened[f.key] ??= i < 2 || Boolean(state.facets?.[f.key]?.length)));
      for (const f of fields) if (opened[f.key] && !options[f.key]) void load(f).catch(() => {});
      first = false;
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
                  const { facets: _facets, ...rest } = o.state();
                  o.update({ ...rest, filter: null });
                  reload(null);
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
        fields.map((f) => {
          const section = accordion({
            title: f.label,
            open: Boolean(opened[f.key]),
            count: (current()[f.key] ?? []).length,
            onToggle: () => {
              opened[f.key] = !opened[f.key];
              if (opened[f.key] && !options[f.key]) void load(f).catch(() => {});
              draw();
            },
            body: () => /** @type {Node[]} */ ([sectionBody(f)].flat().filter(Boolean)),
          });
          if (o.setSections) {
            const remove = iconButton({ icon: "x", label: t("filter.removeSection", { field: f.label }), class: "ct-facets__remove", onclick: () => removeSection(f) });
            section.querySelector(".ct-accordion__head")?.after(remove);
            section.classList.add("ct-facets__section");
          }
          return section;
        }),
        fields.length ? null : h("p", { class: "ct-muted ct-facets__loading" }, t("filter.noSections")),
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
            reload(null);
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
  draw();
  return {
    el: box,
    refresh: () => {
      // The filter was changed from outside (cleared from the button's menu): ticks collected with Ctrl are void.
      staged = null;
      reload(null);
      draw();
    },
    /** @param {boolean} [apply] false when the page is going away: Ctrl-collected ticks are dropped, not applied */
    destroy: (apply = true) => {
      window.removeEventListener("keyup", applyStaged);
      links.removeEventListener(NAMES_EVENT, draw);
      destroyed = true;
      const pending = staged;
      staged = null;
      if (apply && pending) o.update({ ...o.state(), facets: pending });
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
