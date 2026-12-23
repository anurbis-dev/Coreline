// Admin panel, journal (ADR-0009 "Audit"): every journal event newest first, filtered by actor, type, record,
// project, operation and days, with each change as "field: before → after" and an undo per transaction (ADR-0017).

import { byLabel } from "../lib/automation.js";
import { t } from "../i18n/index.js";
import { ApiError, api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, openForm } from "../lib/form.js";
import { formatDateTime } from "../lib/format.js";
import { changeRows, conflictParts, eventLink, journalPath, OPS, readFilter, shorten, startsTx, SYSTEM_TYPES, typeLabel, undoable, writeFilter } from "../lib/journal.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { replaceAddress } from "../lib/router.js";
import { entityType, loadSchema } from "../lib/schema.js";
import { loadProjects } from "./admin-projects.js";
import { button } from "./admin-schema.js";

/**
 * @typedef {import("../lib/journal.js").JournalEvent} JournalEvent
 * @typedef {import("../lib/journal.js").JournalFilter} JournalFilter
 * @typedef {import("../lib/journal.js").Retired} Retired
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("./admin-access.js").AdminUser} AdminUser
 * @typedef {{ type: string, id: number, field?: string, reason: string }} UndoConflict
 */

/** @type {Record<string, string>} */
const OP_LABELS = {
  create: "journal.op.create",
  update: "journal.op.update",
  delete: "journal.op.delete",
  restore: "journal.op.restore",
  purge: "journal.op.purge",
  schema: "journal.op.schema",
};

const PAGE = 100;

/** @param {HTMLElement} el */
export async function renderJournal(el) {
  const [schema, retired, users, projects] = await Promise.all([
    loadSchema(),
    /** @type {Promise<Retired>} */ (api("GET", "/schema/retired")),
    api("GET", "/admin/users").then((/** @type {{ users: AdminUser[] }} */ d) => d.users),
    loadProjects(),
  ]);
  links.setTypes(schema.entityTypes);

  let filter = readFilter(location.search);
  /** @type {JournalEvent[]} */
  let events = [];
  /** The cursor of the next page (the server's `next`), null on the last one. */
  /** @type {string | null} */
  let next = null;
  /** Bumped on every fresh load, so a slow answer for an older filter is dropped. */
  let generation = 0;
  /** Changes shown in full: "seq:field". */
  const expanded = new Set();

  const list = h("ol", { class: "ct-list ct-journal" });
  const status = h("p", { class: "ct-muted ct-journal__status", role: "status" });
  /** The outcome of the last undo; kept while the list reloads. */
  const notice = h("p", { class: "ct-journal__notice", role: "status" });
  const more = button(t("journal.loadMore"), () => void load(true).catch((e) => (status.textContent = errorText(e))));
  const label = (/** @type {string} */ type) => {
    const l = typeLabel(type, schema, retired);
    return l.translate ? t(l.text) : l.text;
  };

  /** @param {boolean} append */
  async function load(append) {
    const mine = append ? generation : ++generation;
    more.disabled = true;
    if (!append) status.textContent = t("app.loading");
    try {
      const page = await api("GET", journalPath(filter, { limit: PAGE, before: append ? next : null }));
      if (mine !== generation) return;
      events = append ? [...events, ...page.events] : page.events;
      next = page.next;
      status.textContent = events.length ? "" : t("journal.empty");
      draw();
    } catch (e) {
      if (mine !== generation) return;
      status.textContent = "";
      throw e;
    } finally {
      if (mine === generation) more.disabled = false;
    }
  }
  // A failed load keeps the filter bar, so a filter can be changed again.
  const refresh = () => void load(false).catch((e) => (status.textContent = errorText(e)));

  /** @param {Partial<JournalFilter>} patch */
  const change = (patch) => {
    filter = { ...filter, ...patch };
    if (!filter.type) filter.id = "";
    replaceAddress(location.pathname + writeFilter(filter));
    drawFilters();
    refresh();
  };

  const filters = h("div", { class: "ct-journal__filters" });
  function drawFilters() {
    /**
     * @param {keyof JournalFilter} key
     * @param {string} text
     * @param {(HTMLElement | null)[]} options
     */
    const select = (key, text, options) =>
      field(text, h("select", { class: "ct-input", onchange: (e) => change({ [key]: /** @type {HTMLSelectElement} */ (e.target).value }) }, h("option", { value: "" }, t("journal.any")), options), filter[key]);
    /** @param {string} value @param {string} text */
    const option = (value, text) => h("option", { value }, text);
    const byLabel = (/** @type {{ label: string }} */ a, /** @type {{ label: string }} */ b) => a.label.localeCompare(b.label);
    const known = new Set([...schema.entityTypes.map((x) => x.key), ...retired.entityTypes.map((x) => x.key), ...SYSTEM_TYPES.map((x) => x.key)]);
    render(
      filters,
      select("actor", t("journal.actor"), [
        ...[...users].sort((a, b) => a.name.localeCompare(b.name)).map((u) => option(String(u.id), `${u.name} (${u.login})`)),
        // An id from a shared link that is not in the list still filters, so it is shown.
        filter.actor && !users.some((u) => String(u.id) === filter.actor) ? option(filter.actor, t("journal.unknownUser", { id: filter.actor })) : null,
      ]),
      select("type", t("journal.type"), [
        h("optgroup", { label: t("journal.recordTypes") }, [...schema.entityTypes].sort(byLabel).map((x) => option(x.key, x.label))),
        retired.entityTypes.length ? h("optgroup", { label: t("journal.retiredTypes") }, [...retired.entityTypes].sort(byLabel).map((x) => option(x.key, x.label))) : null,
        h("optgroup", { label: t("journal.systemTypes") }, SYSTEM_TYPES.map((x) => option(x.key, t(x.label)))),
        // A type from a shared link that this schema does not know any more.
        filter.type && !known.has(filter.type) ? option(filter.type, filter.type) : null,
      ]),
      field(
        t("journal.recordId"),
        h("input", {
          class: "ct-input",
          type: "number",
          min: "0",
          inputmode: "numeric",
          disabled: !filter.type,
          title: filter.type ? null : t("journal.recordIdHint"),
          value: filter.id,
          onchange: (e) => change({ id: /** @type {HTMLInputElement} */ (e.target).value.trim() }),
        }),
      ),
      select("op", t("journal.op"), OPS.map((op) => option(op, t(OP_LABELS[op] ?? op)))),
      select("project", t("journal.project"), [
        ...projects.map((p) => option(String(p.id), p.name)),
        filter.project && !projects.some((p) => String(p.id) === filter.project) ? option(filter.project, t("journal.unknownProject", { id: filter.project })) : null,
      ]),
      field(t("journal.from"), h("input", { class: "ct-input", type: "date", value: filter.from, max: filter.to || null, onchange: (e) => change({ from: /** @type {HTMLInputElement} */ (e.target).value }) })),
      field(t("journal.to"), h("input", { class: "ct-input", type: "date", value: filter.to, min: filter.from || null, onchange: (e) => change({ to: /** @type {HTMLInputElement} */ (e.target).value }) })),
      h("div", { class: "ct-journal__reset" }, button(t("journal.clear"), () => change({ actor: "", type: "", id: "", project: "", op: "", from: "", to: "" }), "ct-button--quiet")),
    );
  }

  function draw() {
    render(list, events.map((ev, i) => eventItem(ev, i)));
    more.hidden = next === null;
  }

  /**
   * @param {JournalEvent} ev
   * @param {number} index
   */
  function eventItem(ev, index) {
    const href = eventLink(ev, schema);
    const record = entityType(schema, ev.entityType) ? links.name({ type: ev.entityType, id: ev.entityId }) : undefined;
    const idText = ev.entityType.startsWith("_") && ev.entityId === 0 ? "" : ` #${ev.entityId}`;
    const subject = `${label(ev.entityType)}${idText}${record && record !== `#${ev.entityId}` ? ` · ${record}` : ""}`;
    const rows = changeRows(ev, schema, retired, { linkName: (ref) => links.name(ref) });
    return h(
      "li",
      { class: "ct-list__item ct-journal__event" },
      h(
        "div",
        { class: "ct-journal__head" },
        h("time", { class: "ct-journal__time", datetime: ev.at }, formatDateTime(ev.at)),
        h("span", { class: "ct-journal__actor" }, byLabel(ev.actor ? ev.actor.name : t("journal.server"), ev.source === "automation" ? { rule: ev.rule ?? null } : null)),
        h("span", { class: "ct-badge" }, t(OP_LABELS[ev.op] ?? ev.op)),
        href ? h("a", { class: "ct-journal__subject", href }, subject) : h("span", { class: "ct-journal__subject" }, subject),
        h("span", { class: "ct-muted ct-journal__tx" }, t("journal.tx", { tx: ev.tx })),
        undoable(ev) && startsTx(events, index) ? h("span", { class: "ct-journal__undo" }, button(t("journal.undo"), () => undo(ev.tx), "ct-button--quiet")) : null,
      ),
      rows.length
        ? h(
            "ul",
            { class: "ct-journal__changes" },
            rows.map((r) => {
              const id = `${ev.seq}:${r.key}`;
              const full = expanded.has(id);
              const show = (/** @type {string} */ text) => {
                if (text === "") return h("span", { class: "ct-muted", "aria-label": t("journal.emptyValue") }, "—");
                return h("span", { class: "ct-journal__value" }, full ? text : shorten(text).text);
              };
              const cut = r.pair ? shorten(r.before).cut || shorten(r.after).cut : shorten(r.value).cut;
              return h(
                "li",
                {},
                h("span", { class: "ct-journal__field" }, `${r.label}: `),
                r.pair ? [show(r.before), h("span", { class: "ct-muted", "aria-label": t("journal.changedTo") }, " → "), show(r.after)] : show(r.value),
                cut
                  ? h(
                      "button",
                      {
                        type: "button",
                        class: "ct-journal__more",
                        "aria-expanded": full ? "true" : "false",
                        onclick: () => {
                          if (full) expanded.delete(id);
                          else expanded.add(id);
                          draw();
                        },
                      },
                      full ? t("journal.showLess") : t("journal.showAll"),
                    )
                  : null,
              );
            }),
          )
        : null,
    );
  }

  /** @param {number} tx */
  async function undo(tx) {
    /** @type {UndoConflict[] | null} */
    let conflicts = null;
    /** @param {{ undone: number }} r */
    const done = (r) => {
      notice.textContent = r.undone ? t("journal.undone", { count: r.undone, tx }) : t("journal.nothingUndone");
      refresh();
    };
    const ok = await confirmAction(t("journal.undoTitle", { tx }), t("journal.undoText"), t("journal.undo"), async () => {
      try {
        done(await api("POST", "/undo", { tx }));
      } catch (e) {
        // Fields changed again since: the server undoes nothing and names them; offer to undo the rest.
        if (e instanceof ApiError && e.status === 409 && Array.isArray(e.details?.conflicts)) conflicts = e.details.conflicts;
        else throw e;
      }
    });
    const found = /** @type {UndoConflict[] | null} */ (conflicts);
    if (!ok || !found) return;
    await openForm({
      title: t("journal.conflictsTitle"),
      fields: [
        {
          key: "conflicts",
          label: t("journal.conflictsText", { count: found.length }),
          type: "custom",
          element: h("ul", { class: "ct-journal__conflicts" }, found.map((c) => {
            const parts = conflictParts(c, schema, retired);
            const record = `${label(c.type)} #${c.id}${parts.field ? ` · ${parts.field}` : ""}`;
            return h("li", {}, t("journal.conflictLine", { record, reason: parts.reasonKey ? t(parts.reasonKey) : parts.reason }));
          })),
          read: () => null,
        },
      ],
      submitLabel: t("journal.undoRest"),
      danger: true,
      submit: async () => done(await api("POST", "/undo", { tx, partial: true })),
    });
  }

  const onNames = () => {
    if (!el.isConnected) links.removeEventListener(NAMES_EVENT, onNames);
    else draw();
  };
  links.addEventListener(NAMES_EVENT, onNames);

  drawFilters();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.journal")), button(t("journal.refresh"), refresh)),
    h("p", { class: "ct-muted" }, t("journal.intro")),
    filters,
    notice,
    status,
    list,
    h("div", { class: "ct-journal__footer" }, more),
  );
  more.hidden = true;
  await load(false);
}

/**
 * A labelled filter control; a select also gets its current value.
 * @param {string} text
 * @param {HTMLInputElement | HTMLSelectElement} control
 * @param {string} [value]
 */
function field(text, control, value) {
  if (value !== undefined && control instanceof HTMLSelectElement) control.value = value;
  return h("label", { class: "ct-journal__filter" }, h("span", { class: "ct-label" }, text), control);
}
