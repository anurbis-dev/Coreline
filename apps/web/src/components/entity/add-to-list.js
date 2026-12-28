// "Add to…" on a grid (ADR-0043): the selected records, or every record the grid shows, go into an ordered list field
// of another record (a playlist's versions), an existing one or a new one made with them. The grid's order is the
// list's order. The append is computed on the server on the current list, so two people adding at once both land.
// The lists offered are the 50 changed last; a search box finds any other by the server's search (ADR-0113).

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h } from "../../lib/dom.js";
import { FormError, formRow, openForm } from "../../lib/form.js";
import { listChoicesQuery, listFieldsFor, listUpdate, MAX_LIST_ITEMS, refsOf } from "../../lib/playlists.js";
import { recordHref } from "../../lib/record-paths.js";
import { navigate } from "../../lib/router.js";
import { showMessage, showUndo } from "../../ui/toast.js";

const NEW = "@new";
/** Typing pauses this long before the lists are searched. */
const SEARCH_MS = 250;

/**
 * @param {{ schema: import("../../lib/schema.js").Schema, typeKey: string, projectId: number | null,
 *   selected: number[], shown: number[] }} o `selected` in the grid's order; `shown` every record of the view in order
 */
export async function openAddToList(o) {
  const choices = listFieldsFor(o.schema, o.typeKey).filter(({ type }) => !type.projectScoped || o.projectId !== null);
  if (!choices.length) return;
  /** @type {{ value: string, label: string }[]} */
  const which = [];
  if (o.selected.length) which.push({ value: "selected", label: t("addToList.selected", { count: o.selected.length }) });
  which.push({ value: "shown", label: t("addToList.shown", { count: o.shown.length }) });

  // The lists of the first choice; another choice reads its own when picked.
  const target = h("select", { class: "ct-input", id: "ct-form-target", "aria-label": t("addToList.target") });
  const name = h("input", { class: "ct-input", id: "ct-form-name", autocomplete: "off", placeholder: t("addToList.newName") });
  const nameRow = h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-form-name" }, t("addToList.name")), name);
  // A search over the list type's records: empty, the ones changed last.
  const search = h("input", { class: "ct-input", id: "ct-form-find", type: "search", autocomplete: "off", placeholder: t("addToList.searchPlaceholder"), "aria-label": t("addToList.search") });
  const found = h("p", { class: "ct-muted ct-form__hint ct-add-list__found", role: "status", "aria-live": "polite" });
  let filling = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let searchTimer;
  /**
   * Reads the lists to offer. `keep`: the same list type is read again (a search), so the list picked stays picked if
   * it is among the results; another list type starts from its own lists.
   * @param {number} index
   * @param {boolean} keep
   */
  const fill = async (index, keep) => {
    clearTimeout(searchTimer);
    const mine = ++filling;
    const { type } = /** @type {typeof choices[number]} */ (choices[index]);
    const text = search.value.trim();
    const kept = keep ? target.value : NEW;
    target.setAttribute("aria-busy", "true");
    found.textContent = text ? t("addToList.searching") : "";
    try {
      const { records } = await api("POST", "/query", listChoicesQuery(type, o.projectId, text));
      // Another list or search meanwhile: its own call fills the choices.
      if (mine !== filling) return;
      const display = type.displayField;
      const rows = /** @type {{ id: number, fields: Record<string, unknown> }[]} */ (records);
      target.replaceChildren(
        h("option", { value: NEW }, t("addToList.new", { type: type.label })),
        ...rows.map((r) => h("option", { value: String(r.id) }, String((display ? r.fields[display] : null) ?? `${type.label} ${r.id}`))),
      );
      // The list picked stays when it is among the results; otherwise a search picks its newest changed match.
      const pick = kept !== NEW && rows.some((r) => String(r.id) === kept) ? kept : text && rows[0] ? String(rows[0].id) : NEW;
      target.value = pick;
      found.textContent = text ? (rows.length ? t("addToList.found", { count: rows.length }) : t("addToList.noMatch", { type: type.labelPlural ?? type.label })) : "";
    } catch {
      if (mine !== filling) return;
      // Nothing read: a new list can still be made, and the box says the lists could not be read (rule 10).
      target.replaceChildren(h("option", { value: NEW }, t("addToList.new", { type: type.label })));
      found.textContent = t("addToList.searchFailed");
    } finally {
      if (mine === filling) {
        target.removeAttribute("aria-busy");
        nameRow.hidden = target.value !== NEW;
      }
    }
  };
  target.addEventListener("change", () => (nameRow.hidden = target.value !== NEW));
  const list = h(
    "select",
    { class: "ct-input", id: "ct-form-list", onchange: () => void fill(Number(list.value), false) },
    choices.map((c, i) => h("option", { value: String(i) }, `${c.type.label} · ${c.field.label}`)),
  );
  const current = () => Number(choices.length > 1 ? list.value : 0);
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    // Busy from the first key: Add waits for the lists this text finds, not the ones on screen.
    target.setAttribute("aria-busy", "true");
    searchTimer = setTimeout(() => void fill(current(), true), SEARCH_MS);
  });
  // Enter searches at once; it does not send the form with a half-read list.
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    void fill(current(), true);
  });
  await fill(0, false);

  await openForm({
    title: t("addToList.title"),
    submitLabel: t("addToList.submit"),
    fields: [
      { key: "which", label: t("addToList.which"), type: "select", options: which, value: which[0]?.value ?? "shown" },
      ...(choices.length > 1 ? [{ key: "list", label: t("addToList.list"), type: /** @type {const} */ ("custom"), element: list, read: () => list.value }] : []),
      {
        key: "target",
        label: t("addToList.target"),
        type: "rows",
        element: h("div", { class: "ct-form__rows" }, formRow(t("addToList.search"), search, { id: "ct-form-find" }), formRow(t("addToList.target"), target, { id: "ct-form-target" }), found, nameRow),
        read: () => target.value,
      },
    ],
    submit: async (v) => {
      // A search still being read: the list picked may not be the one meant.
      if (target.hasAttribute("aria-busy")) throw new FormError(t("addToList.wait"));
      const choice = /** @type {typeof choices[number]} */ (choices[Number(v.list ?? 0)]);
      const refs = refsOf(o.typeKey, v.which === "selected" ? o.selected : o.shown);
      if (!refs) throw new FormError(t("addToList.tooMany", { max: MAX_LIST_ITEMS }));
      if (!refs.length) throw new FormError(t("addToList.nothing"));
      const { type, field } = choice;
      if (v.target === NEW) {
        v.name = name.value.trim();
        if (!v.name && type.displayField) throw new FormError(t("addToList.nameRequired"));
        /** @type {Record<string, unknown>} */
        const fields = { [field.key]: refs };
        if (type.displayField && v.name) fields[type.displayField] = v.name;
        if (type.projectScoped) fields.project = { type: "project", id: o.projectId };
        const res = await api("POST", "/batch", { ops: [{ op: "create", type: type.key, fields }] });
        const made = /** @type {{ id: number }} */ (res.records[0]);
        showMessage(t("addToList.created", { type: type.label, count: refs.length }));
        navigate(recordHref(o.schema, { type: type.key, id: made.id }, o.projectId));
        return;
      }
      const ref = { type: type.key, id: Number(v.target) };
      const { tx, changed } = await api("POST", "/bulk/update", listUpdate(ref, field.key, { append: refs }));
      if (!changed || tx === null || tx === undefined) showMessage(t("addToList.already"));
      else showUndo(t("addToList.added", { count: refs.length, list: target.selectedOptions[0]?.textContent ?? "" }), () => api("POST", "/undo", { tx }));
    },
  });
}

/**
 * Whether a grid of this type can add its records to some list.
 * @param {import("../../lib/schema.js").Schema} schema
 * @param {string} typeKey
 * @param {number | null} projectId
 */
export function canAddToList(schema, typeKey, projectId) {
  return listFieldsFor(schema, typeKey).some(({ type }) => !type.projectScoped || projectId !== null);
}
