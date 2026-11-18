// The Filter button (ADR-0034): quick lists of values with counts, compiled to the one filter language, and the full
// filter builder behind them. Holding Ctrl collects several choices and applies them when Ctrl is released, so a big
// view is not filtered again after every tick.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { countConditions, viewFilter } from "../../lib/grid-state.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { usedFields } from "../../lib/project-settings.js";
import { choicesOf } from "../../lib/schema.js";
import { accordion, checkItem } from "../../ui/controls.js";
import { icon } from "../../ui/icons.js";
import { openPopover } from "../../ui/popover.js";
import { editFilter } from "../ct-filter-dialog.js";

/**
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/grid-state.js").GridState} GridState
 */

const FACET_TYPES = new Set(["status", "enum", "entity"]);
const MAX_FACETS = 6;
const PAGE = 6;

/**
 * The fields offered as quick filters: statuses, then other choices, then links.
 * @param {EntityType} type
 */
export function facetFields(type) {
  const rank = (/** @type {Field} */ f) => (f.type === "status" ? 0 : f.type === "enum" ? 1 : 2);
  return usedFields(type.fields)
    .filter((f) => FACET_TYPES.has(f.type) && !f.builtin)
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, MAX_FACETS);
}

/**
 * @param {GridState} state
 */
export function activeFilterCount(state) {
  return countConditions(state.filter) + Object.values(state.facets ?? {}).filter((v) => v.length).length;
}

/**
 * Opens the filter panel.
 * @param {{ anchor: HTMLElement, schema: Schema, type: EntityType, projectId: number | null, extra?: unknown, state: () => GridState, update: (state: GridState) => void }} o
 */
export function openFacets(o) {
  const fields = facetFields(o.type);
  /** @type {Record<string, { value: unknown, label: string, count: number }[]>} */
  const options = {};
  /** @type {Record<string, boolean>} */
  const opened = Object.fromEntries(fields.map((f, i) => [f.key, i < 2 || Boolean(o.state().facets?.[f.key]?.length)]));
  /** @type {Record<string, number>} */
  const limits = {};
  /** Choices collected while Ctrl is held. @type {Record<string, unknown[]> | null} */
  let staged = null;
  const box = h("div", { class: "ct-facets" });

  const current = () => staged ?? o.state().facets ?? {};
  const label = (/** @type {Field} */ f, /** @type {unknown} */ value) => {
    if (value === null || value === undefined) return t("filter.noValue");
    if (f.type === "entity") return links.name(/** @type {{ type: string, id: number }} */ (value)) ?? "…";
    const choice = choicesOf(o.schema, f).find((c) => c.key === value);
    return choice?.label ?? String(value);
  };
  /** The newest request per field: a late answer for an older filter must not overwrite newer counts. @type {Record<string, number>} */
  const asked = {};
  const load = async (/** @type {Field} */ f) => {
    const ticket = (asked[f.key] = (asked[f.key] ?? 0) + 1);
    // Counts leave out this field's own choice, so the other values stay visible and countable.
    const { facets = {}, ...rest } = o.state();
    const { [f.key]: _own, ...others } = facets;
    const filter = viewFilter({ ...rest, facets: others }, o.projectId, o.extra);
    const { groups } = await api("POST", "/group-counts", { type: o.type.key, field: f.key, ...(filter ? { filter } : {}) });
    if (ticket !== asked[f.key]) return;
    options[f.key] = /** @type {{ value: unknown, count: number }[]} */ (groups).map((g) => ({ value: g.value, count: g.count, label: "" }));
    draw();
  };
  /**
   * After the filter changed: counts of the other fields depend on it. Open sections load again, closed ones when
   * opened. The changed field's own counts leave out its own choice, so they stay.
   * @param {string | null} changed
   */
  const refresh = (changed) => {
    for (const f of fields) {
      if (f.key === changed) continue;
      if (opened[f.key]) void load(f).catch(() => {});
      else {
        // Any answer still on its way is for the old filter.
        asked[f.key] = (asked[f.key] ?? 0) + 1;
        delete options[f.key];
      }
    }
  };
  const toggle = (/** @type {Field} */ f, /** @type {unknown} */ value, /** @type {MouseEvent} */ e) => {
    const chosen = current()[f.key] ?? [];
    const key = JSON.stringify(value);
    const next = chosen.some((v) => JSON.stringify(v) === key) ? chosen.filter((v) => JSON.stringify(v) !== key) : [...chosen, value];
    const facets = { ...current(), [f.key]: next };
    if (!next.length) delete facets[f.key];
    if (e.ctrlKey || e.metaKey) {
      staged = facets;
      draw();
      return;
    }
    staged = null;
    o.update({ ...o.state(), facets });
    refresh(f.key);
    draw();
  };
  const applyStaged = (/** @type {KeyboardEvent} */ e) => {
    if ((e.key === "Control" || e.key === "Meta") && staged) {
      const facets = staged;
      staged = null;
      o.update({ ...o.state(), facets });
      refresh(null);
      draw();
    }
  };

  const draw = () => {
    const state = o.state();
    const any = activeFilterCount(state) > 0;
    render(
      box,
      h(
        "div",
        { class: "ct-facets__head" },
        h("span", { class: "ct-facets__title ct-mono" }, staged ? t("filter.releaseCtrl") : t("grid.filter")),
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
                  refresh(null);
                  draw();
                },
              },
              t("filter.clearAll"),
            )
          : null,
      ),
      fields.map((f) => {
        const chosen = current()[f.key] ?? [];
        return accordion({
          title: f.label,
          open: Boolean(opened[f.key]),
          count: chosen.length,
          onToggle: () => {
            opened[f.key] = !opened[f.key];
            if (opened[f.key] && !options[f.key]) void load(f);
            draw();
          },
          body: () => {
            const list = options[f.key];
            if (!list) return h("p", { class: "ct-muted ct-facets__loading" }, t("app.loading"));
            const limit = limits[f.key] ?? PAGE;
            const named = list.map((x) => ({ ...x, label: label(f, x.value) }));
            // A chosen value stays listed even when other filters leave it with nothing.
            for (const v of chosen) if (!named.some((x) => JSON.stringify(x.value) === JSON.stringify(v))) named.push({ value: v, label: label(f, v), count: 0 });
            return [
              ...named.slice(0, limit).map((x) => checkItem({ checked: chosen.some((v) => JSON.stringify(v) === JSON.stringify(x.value)), label: x.label, badge: String(x.count), onclick: (e) => toggle(f, x.value, e) })),
              ...(named.length > limit
                ? [
                    h(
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
                      t("filter.showMore", { count: named.length - limit }),
                    ),
                  ]
                : []),
            ];
          },
        });
      }),
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-facets__advanced",
          onclick: async () => {
            handle?.close();
            const filter = await editFilter({ schema: o.schema, type: o.type, filter: o.state().filter });
            if (filter !== undefined) o.update({ ...o.state(), filter });
          },
        },
        icon("sliders"),
        countConditions(state.filter) ? t("filter.advancedCount", { count: countConditions(state.filter) }) : t("filter.advanced"),
      ),
    );
  };

  for (const f of fields) if (opened[f.key]) void load(f);
  draw();
  window.addEventListener("keyup", applyStaged);
  links.addEventListener(NAMES_EVENT, draw);
  /** @type {import("../../ui/popover.js").PopoverHandle | null} */
  const handle = openPopover({
    anchor: o.anchor,
    align: "end",
    className: "ct-pop--facets",
    content: box,
    onClose: () => {
      window.removeEventListener("keyup", applyStaged);
      links.removeEventListener(NAMES_EVENT, draw);
      if (staged) o.update({ ...o.state(), facets: staged });
    },
  });
  if (!handle) {
    window.removeEventListener("keyup", applyStaged);
    links.removeEventListener(NAMES_EVENT, draw);
  }
}
