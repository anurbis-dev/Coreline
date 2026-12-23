// Admin panel, activity feeds section (ADR-0079): what a type's feed shows on its record page, studio-wide or for one
// project (a project rule replaces the studio rule whole). One type's rule is saved or reset at a time on the server,
// under the settings lock, so two administrators editing two types both keep their changes; the server journals it
// and checks the rule against the schema, and its refusal is shown as it says.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText } from "../lib/form.js";
import { ANY_TYPE, editable, fieldsMode, listableFields, relatedTypes, ruleOf, sameRule, withoutStale } from "../lib/feed-rules.js";
import { replaceAddress } from "../lib/router.js";
import { forgetSchema, loadSchema } from "../lib/schema.js";
import { loadProjects } from "./admin-projects.js";
import { button } from "./admin-schema.js";

/**
 * @typedef {import("../lib/feed-rules.js").FeedRule} FeedRule
 * @typedef {import("../lib/feed-rules.js").FeedPart} FeedPart
 * @typedef {import("../lib/feed-rules.js").FeedSetting} FeedSetting
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {ReturnType<typeof editable>} Draft
 * @typedef {Draft["related"][string]} DraftPart
 * @typedef {{ feeds: FeedSetting, defaultRule: FeedRule, noteType: string, noise: Record<string, string[]> }} FeedsAnswer
 */

let uid = 0;

/**
 * A check box with its label.
 * @param {string} label
 * @param {boolean} checked
 * @param {(on: boolean) => void} onchange
 * @param {string | null} [hint]
 */
function check(label, checked, onchange, hint = null) {
  return h(
    "label",
    { class: "ct-check ct-feeds__check" },
    h("input", { type: "checkbox", checked, onchange: (/** @type {Event} */ e) => onchange(/** @type {HTMLInputElement} */ (e.target).checked) }),
    h("span", {}, label, hint ? h("span", { class: "ct-muted ct-feeds__hint" }, hint) : null),
  );
}

/**
 * The field changes a part shows: none, every field but noise, or a chosen list.
 * @param {DraftPart} part
 * @param {EntityType | null} type null for "every other type": no list to choose from
 * @param {string[]} noise the type's fields "all" leaves out
 * @param {() => void} changed
 */
function fieldsChoice(part, type, noise, changed) {
  const name = `ct-feeds-fields-${++uid}`;
  const mode = fieldsMode(part);
  const fields = type ? listableFields(type) : [];
  /** @param {"none" | "all" | "chosen"} value @param {string} label */
  const radio = (value, label) =>
    h(
      "label",
      { class: "ct-check ct-feeds__check" },
      h("input", {
        type: "radio",
        name,
        checked: mode === value,
        onchange: () => {
          part.fields = value === "all" ? "all" : value === "chosen" ? [(fields.find((f) => !noise.includes(f.key)) ?? fields[0])?.key ?? ""].filter(Boolean) : [];
          changed();
        },
      }),
      h("span", {}, label),
    );
  // What "all" leaves out that a person would recognise: thumbnail fields (built-in and computed ones never show).
  const shownNoise = type ? fields.filter((f) => noise.includes(f.key)).map((f) => f.label) : [];
  return h(
    "fieldset",
    { class: "ct-feeds__fields" },
    h("legend", { class: "ct-feeds__legend" }, t("feeds.fieldChanges")),
    h(
      "div",
      { class: "ct-feeds__row" },
      radio("none", t("feeds.fieldsNone")),
      radio("all", t("feeds.fieldsAll")),
      type && fields.length ? radio("chosen", t("feeds.fieldsChosen")) : null,
    ),
    mode === "all" ? h("p", { class: "ct-muted ct-feeds__hint" }, shownNoise.length ? t("feeds.noiseNamed", { fields: shownNoise.join(", ") }) : t("feeds.noise")) : null,
    mode === "chosen" && type
      ? h(
          "div",
          { class: "ct-feeds__picker" },
          fields.map((f) =>
            check(f.label, Array.isArray(part.fields) && part.fields.includes(f.key), (on) => {
              const list = Array.isArray(part.fields) ? part.fields.filter((k) => k !== f.key) : [];
              part.fields = on ? [...list, f.key] : list;
              changed();
            }),
          ),
        )
      : null,
  );
}

/**
 * Lifecycle, statuses, field changes and cascades of one kind of record.
 * @param {DraftPart} part
 * @param {EntityType | null} type
 * @param {string[]} noise
 * @param {() => void} changed
 */
function partControls(part, type, noise, changed) {
  return [
    h(
      "div",
      { class: "ct-feeds__row" },
      check(t("feeds.lifecycle"), part.lifecycle, (on) => {
        part.lifecycle = on;
        changed();
      }),
      check(t("feeds.statuses"), part.statuses, (on) => {
        part.statuses = on;
        changed();
      }),
      check(
        t("feeds.cascades"),
        part.cascades,
        (on) => {
          part.cascades = on;
          changed();
        },
        t("feeds.cascadesHint"),
      ),
    ),
    fieldsChoice(part, type, noise, changed),
  ];
}

/** @returns {DraftPart} */
const hiddenPart = () => ({ lifecycle: false, statuses: false, fields: [], cascades: false });

/** @param {DraftPart} p */
const isHidden = (p) => !p.lifecycle && !p.statuses && !p.cascades && fieldsMode(p) === "none";

/**
 * The rule to send, a copy of the draft (a listed related type with nothing on is kept: it hides that type).
 * @param {Draft} draft
 * @returns {FeedRule}
 */
const ruleOfDraft = (draft) => JSON.parse(JSON.stringify(draft));

/** @param {HTMLElement} el */
export async function renderFeeds(el) {
  forgetSchema();
  const [schema, projects, first] = await Promise.all([loadSchema(), loadProjects(), /** @type {Promise<FeedsAnswer>} */ (api("GET", "/activity/feeds"))]);
  let data = first;
  const types = [...schema.entityTypes].sort((a, b) => a.label.localeCompare(b.label));
  const params = new URLSearchParams(location.search);
  const askedProject = Number(params.get("project"));
  /** @type {number | null} */
  let scope = projects.some((p) => p.id === askedProject) ? askedProject : null;
  let typeKey = types.some((x) => x.key === params.get("type")) ? /** @type {string} */ (params.get("type")) : (types[0]?.key ?? "");
  /** @type {Draft} */
  let draft = editable({});
  let busy = false;
  const status = h("p", { class: "ct-muted", role: "status" });
  const body = h("div", { class: "ct-feeds" });

  const current = () => ruleOf(data.feeds, data.defaultRule, typeKey, scope);
  /** What applies now, without keys the schema no longer has (the server ignores them when it reads the rule). */
  const applied = () => withoutStale(current().rule, schema.entityTypes, typeKey);
  const dirty = () => !sameRule(ruleOfDraft(draft), applied());
  /** Starts editing what applies now, without keys the schema no longer has. */
  const startDraft = () => {
    draft = editable(applied());
  };
  const address = () => replaceAddress(`/admin/feeds?type=${encodeURIComponent(typeKey)}${scope ? `&project=${scope}` : ""}`);

  /** @param {string} text @param {"status" | "alert"} [role] */
  const say = (text, role = "status") => {
    status.className = role === "alert" ? "ct-form__error" : "ct-muted";
    status.setAttribute("role", role);
    status.textContent = text;
  };

  /**
   * Leaves the shown rule; asks first when it has unsaved changes.
   * @param {() => void} go
   * @param {() => void} stay puts the picker back
   */
  const leave = (go, stay) => {
    if (!dirty()) return go();
    void confirmAction(t("feeds.discardTitle"), t("feeds.discardText"), t("feeds.discard"), async () => {}).then((ok) => (ok ? go() : stay()));
  };

  const typePicker = /** @type {HTMLSelectElement} */ (
    h("select", {
      class: "ct-input ct-admin__switch",
      "aria-label": t("feeds.type"),
      onchange: () => {
        const next = typePicker.value;
        leave(
          () => {
            typeKey = next;
            address();
            startDraft();
            say("");
            draw();
          },
          () => (typePicker.value = typeKey),
        );
      },
    })
  );
  const scopePicker = /** @type {HTMLSelectElement} */ (
    h(
      "select",
      {
        class: "ct-input ct-admin__switch",
        "aria-label": t("feeds.scope"),
        onchange: () => {
          const next = scopePicker.value ? Number(scopePicker.value) : null;
          leave(
            () => {
              scope = next;
              address();
              startDraft();
              say("");
              draw();
            },
            () => (scopePicker.value = scope === null ? "" : String(scope)),
          );
        },
      },
      h("option", { value: "", selected: scope === null }, t("feeds.studio")),
      projects.map((p) => h("option", { value: String(p.id), selected: p.id === scope }, p.name)),
    )
  );

  /**
   * Saves or removes this type's rule in the shown scope; the server's refusal is shown as it says.
   * @param {FeedRule | null} rule
   * @param {string} working
   * @param {string} done
   */
  const send = async (rule, working, done) => {
    if (busy) return;
    busy = true;
    say(working);
    draw();
    try {
      await api("PUT", `/activity/feeds/${encodeURIComponent(typeKey)}`, { rule, ...(scope !== null ? { project: scope } : {}) });
      data = await api("GET", "/activity/feeds");
      startDraft();
      say(done);
    } catch (e) {
      say(errorText(e), "alert");
    } finally {
      busy = false;
      draw();
    }
  };

  const draw = () => {
    const type = types.find((x) => x.key === typeKey);
    render(
      typePicker,
      types.map((x) => {
        const own = scope !== null ? data.feeds.projects[String(scope)]?.[x.key] : data.feeds.types[x.key];
        return h("option", { value: x.key, selected: x.key === typeKey }, own ? t("feeds.typeCustom", { name: x.label }) : x.label);
      }),
    );
    if (!type) {
      render(body, h("p", { class: "ct-muted" }, t("feeds.noTypes")));
      return;
    }
    const { source } = current();
    const noise = data.noise[type.key] ?? [];
    const changed = () => {
      say("");
      draw();
    };
    const sourceText =
      scope === null
        ? source === "default"
          ? t("feeds.sourceDefault")
          : t("feeds.sourceStudio")
        : source === "project"
          ? t("feeds.sourceProject")
          : source === "studio"
            ? t("feeds.sourceFollowsStudio")
            : t("feeds.sourceFollowsDefault");
    // Types whose records link to this one, and any a stored rule names that no longer link (still edited, not lost).
    const linking = relatedTypes(schema.entityTypes, type.key, data.noteType);
    const named = Object.keys(draft.related)
      .filter((k) => k !== ANY_TYPE && !linking.some((x) => x.key === k))
      .map((k) => schema.entityTypes.find((x) => x.key === k))
      .filter((x) => !!x);
    const any = draft.related[ANY_TYPE];
    const canSave = !busy && dirty();
    const hasOwn = source === (scope === null ? "studio" : "project");
    render(
      body,
      h("p", { class: "ct-feeds__source" }, sourceText),
      h(
        "section",
        { class: "ct-feeds__card" },
        h("h3", { class: "ct-feeds__title" }, t("feeds.ownTitle", { name: type.label })),
        h(
          "div",
          { class: "ct-feeds__row" },
          check(t("feeds.notes"), draft.notes, (on) => {
            draft.notes = on;
            changed();
          }),
        ),
        partControls(draft, type, noise, changed),
      ),
      h("h3", { class: "ct-feeds__heading" }, t("feeds.relatedTitle")),
      h("p", { class: "ct-muted" }, t("feeds.relatedIntro", { name: type.label })),
      h(
        "section",
        { class: "ct-feeds__card" },
        h(
          "div",
          { class: "ct-feeds__card-head" },
          check(t("feeds.anyType"), !!any, (on) => {
            if (on) draft.related[ANY_TYPE] = { lifecycle: true, statuses: true, fields: [], cascades: false };
            else delete draft.related[ANY_TYPE];
            changed();
          }),
        ),
        any ? partControls(any, null, [], changed) : h("p", { class: "ct-muted ct-feeds__hint" }, t("feeds.anyTypeOff")),
      ),
      [...linking, ...named].map((rt) => {
        const own = draft.related[rt.key];
        const mode = !own ? "inherit" : isHidden(own) ? "hide" : "own";
        const picker = /** @type {HTMLSelectElement} */ (
          h(
            "select",
            {
              class: "ct-input ct-feeds__mode",
              "aria-label": t("feeds.modeOf", { name: rt.labelPlural }),
              onchange: () => {
                if (picker.value === "inherit") delete draft.related[rt.key];
                else if (picker.value === "hide") draft.related[rt.key] = hiddenPart();
                else {
                  // Starts from "every other type" when that shows something, so "own settings" never opens empty.
                  const from = any && !isHidden(any) ? { ...any, fields: any.fields === "all" ? /** @type {"all"} */ ("all") : [] } : null;
                  draft.related[rt.key] = from ?? { lifecycle: true, statuses: true, fields: [], cascades: false };
                }
                changed();
              },
            },
            h("option", { value: "inherit", selected: mode === "inherit" }, any ? t("feeds.modeInherit") : t("feeds.modeInheritHidden")),
            h("option", { value: "own", selected: mode === "own" }, t("feeds.modeOwn")),
            h("option", { value: "hide", selected: mode === "hide" }, t("feeds.modeHide")),
          )
        );
        return h(
          "section",
          { class: "ct-feeds__card" },
          h("div", { class: "ct-feeds__card-head" }, h("span", { class: "ct-feeds__type" }, rt.labelPlural), picker),
          own && mode === "own" ? partControls(own, rt, data.noise[rt.key] ?? [], changed) : null,
        );
      }),
      h(
        "div",
        { class: "ct-feeds__actions" },
        button(
          t("feeds.save"),
          () => void send(ruleOfDraft(draft), t("feeds.saving"), t("feeds.saved", { name: type.label })),
          "ct-button--primary",
        ),
        dirty() ? button(t("feeds.undo"), () => (startDraft(), changed())) : null,
        hasOwn
          ? button(scope === null ? t("feeds.resetStudio") : t("feeds.resetProject"), () =>
              void confirmAction(
                scope === null ? t("feeds.resetStudioTitle", { name: type.label }) : t("feeds.resetProjectTitle", { name: type.label }),
                scope === null ? t("feeds.resetStudioText") : t("feeds.resetProjectText"),
                scope === null ? t("feeds.resetStudio") : t("feeds.resetProject"),
                async () => {},
              ).then((ok) => void (ok && send(null, t("feeds.resetting"), scope === null ? t("feeds.resetStudioDone", { name: type.label }) : t("feeds.resetProjectDone", { name: type.label })))),
            )
          : null,
      ),
    );
    const [save, ...rest] = /** @type {HTMLButtonElement[]} */ ([...body.querySelectorAll(".ct-feeds__actions button")]);
    if (save) save.disabled = !canSave;
    for (const b of rest) b.disabled = busy;
  };

  startDraft();
  draw();
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.feeds")), h("div", { class: "ct-feeds__pickers" }, scopePicker, typePicker)),
    h("p", { class: "ct-muted" }, t("feeds.intro")),
    body,
    status,
  );
}
