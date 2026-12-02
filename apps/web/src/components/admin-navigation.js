// Admin panel, navigation section (ADR-0045): which project types are tabs of the project bar and in which order. The
// other types a project uses are under "More". Studio-wide for now; a per-project order comes with project templates.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { moveRow, navOfRows, navRows } from "../lib/project-nav.js";
import { forgetSchema, loadSchema } from "../lib/schema.js";
import { forgetUiSettings, loadUiSettings, PROJECT_NAV, projectNavOf } from "../lib/ui-settings.js";
import { iconButton } from "../ui/controls.js";
import { button } from "./admin-schema.js";

/**
 * @param {string} name
 * @param {string} label
 * @param {boolean} disabled
 * @param {() => void} onclick
 */
function moveButton(name, label, disabled, onclick) {
  const b = iconButton({ icon: name, label, onclick });
  b.disabled = disabled;
  return b;
}

/** @param {HTMLElement} el */
export async function renderNavigation(el) {
  forgetSchema();
  forgetUiSettings();
  const [schema, ui] = await Promise.all([loadSchema(), loadUiSettings()]);
  let rows = navRows(schema.entityTypes, projectNavOf(ui));
  const saved = JSON.stringify(navOfRows(rows));
  const status = h("p", { class: "ct-muted", role: "status" });
  const list = h("ol", { class: "ct-nav-editor" });

  const draw = () => {
    const firstOut = rows.findIndex((r) => !r.inBar);
    render(
      list,
      rows.map((row, i) =>
        h(
          "li",
          { class: `ct-nav-editor__row${row.inBar ? "" : " ct-nav-editor__row--more"}${i === firstOut && i > 0 ? " ct-nav-editor__row--split" : ""}` },
          h(
            "label",
            { class: "ct-nav-editor__label" },
            h("input", {
              type: "checkbox",
              checked: row.inBar,
              onchange: (/** @type {Event} */ e) => {
                const on = /** @type {HTMLInputElement} */ (e.target).checked;
                // A type put in the bar joins the end of the tabs; one taken out goes to the top of "More".
                const rest = rows.filter((r) => r !== row);
                const tabs = rest.filter((r) => r.inBar);
                const others = rest.filter((r) => !r.inBar);
                rows = [...tabs, { ...row, inBar: on }, ...others];
                draw();
              },
            }),
            h("span", {}, row.label),
            h("span", { class: "ct-muted ct-nav-editor__key" }, row.key),
          ),
          row.inBar
            ? h(
                "span",
                { class: "ct-nav-editor__moves" },
                moveButton("arrow-up", t("admin.navUp"), i === 0, () => ((rows = moveRow(rows, i, -1)), draw())),
                moveButton("arrow-down", t("admin.navDown"), !rows[i + 1]?.inBar, () => ((rows = moveRow(rows, i, 1)), draw())),
              )
            : h("span", { class: "ct-muted ct-nav-editor__more" }, t("nav.more")),
        ),
      ),
    );
    status.textContent = JSON.stringify(navOfRows(rows)) === saved ? "" : t("admin.navUnsaved");
  };

  const save = async () => {
    try {
      await api("PATCH", "/settings", { [PROJECT_NAV]: navOfRows(rows) });
      forgetUiSettings();
      await renderNavigation(el);
      /** @type {HTMLElement | null} */ (el.querySelector('[role="status"]'))?.replaceChildren(t("settings.saved"));
    } catch (e) {
      status.textContent = errorText(e);
    }
  };

  draw();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.navigation"))),
    h("p", { class: "ct-muted" }, t("admin.navIntro")),
    list,
    h("div", { class: "ct-settings__actions" }, button(t("form.save"), () => void save(), "ct-button--primary"), status),
  );
}
