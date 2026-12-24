// Admin panel, outgoing webhooks (ADR-0091): the list with each hook's state, a hook's page (what it sends, its
// state and what to do about it, "Send test", the secret rotation, the delivery log with details and "Redeliver"), and
// the editor with the server's refusals shown beside the part they point at. Hooks are checked and sent by the server;
// this screen shows what it says.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { conditionText, keyFromName } from "../lib/automation.js";
import { h, render } from "../lib/dom.js";
import { formatDateTime } from "../lib/format.js";
import { confirmAction, errorText, FormError, formSection, openForm } from "../lib/form.js";
import { recordHref } from "../lib/record-paths.js";
import { navigate } from "../lib/router.js";
import { choicesOf, entityType, forgetSchema, loadSchema } from "../lib/schema.js";
import {
  attemptOutcome,
  cleanDefinition,
  DELIVERY_STATES,
  deliveryStatus,
  emptyHookDefinition,
  errorsByPart,
  HOOK_OPS,
  hookStatus,
  prettyBody,
  urlHost,
  waitingForWorker,
} from "../lib/webhooks.js";
import { showSecretOnce } from "./account-view.js";
import { loadProjects } from "./admin-projects.js";
import { button, reload } from "./admin-schema.js";
import { editFilter } from "./ct-filter-dialog.js";
import { showError } from "../ui/toast.js";

/**
 * @typedef {import("../lib/webhooks.js").Hook} Hook
 * @typedef {import("../lib/webhooks.js").HookDefinition} HookDefinition
 * @typedef {import("../lib/webhooks.js").Delivery} Delivery
 * @typedef {import("../lib/webhooks.js").DeliveryDetail} DeliveryDetail
 * @typedef {import("../lib/webhooks.js").Attempt} Attempt
 * @typedef {import("../lib/webhooks.js").TestResult} TestResult
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {{ id: number, login: string, name: string, isAdmin?: boolean, active: boolean }} UserOption
 */

/** A wait shorter than this shows no "Sending…" (docs/ui-states.md rule 9). */
const QUIET_MS = 300;
/** How often an open pending delivery is read again while it is about to be tried. */
const POLL_MS = 3000;

const base = "/admin/webhooks";
const hookPath = (/** @type {string} */ key) => `${base}/${encodeURIComponent(key)}`;

/** The outcome of an action that moved to another page (created, deleted), shown once there. */
let flash = "";
const takeFlash = () => {
  const text = flash;
  flash = "";
  return text;
};

/**
 * A badge of a state: its text and tone.
 * @param {string} text
 * @param {"on" | "danger" | "off"} tone
 */
const badge = (text, tone) => h("span", { class: tone === "on" ? "ct-badge ct-badge--on" : tone === "danger" ? "ct-badge ct-badge--danger" : "ct-badge" }, text);

/**
 * The "why" line of a hook's state, its times in the reader's own format.
 * @param {Hook} hook
 */
function whyText(hook) {
  const why = hookStatus(hook).why;
  if (!why) return null;
  const params = { ...why.params };
  if (typeof params.since === "string" && params.since) params.since = formatDateTime(params.since);
  return t(why.key, params);
}

/** @param {Schema} schema @param {string[]} types */
const typeNames = (schema, types) => types.map((k) => entityType(schema, k)?.labelPlural ?? k).join(", ");
/** @param {string[]} ops */
const opNames = (ops) => HOOK_OPS.filter((o) => ops.includes(o)).map((o) => t(`webhooks.op.${o}`)).join(", ");

// --- The list ------------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {string} [message] the outcome of the last action
 */
export async function renderWebhooks(el, message = "") {
  message ||= takeFlash();
  // The schema fresh: hooks name types and fields an administrator may have just added.
  forgetSchema();
  /** @type {[Schema, { webhooks: Hook[] }]} */
  let loaded;
  try {
    loaded = await Promise.all([loadSchema(), /** @type {Promise<{ webhooks: Hook[] }>} */ (api("GET", "/webhooks"))]);
  } catch (e) {
    render(el, h("h2", { class: "ct-section-title" }, t("admin.webhooks")), h("p", { class: "ct-form__error", role: "alert" }, errorText(e)), button(t("record.retry"), () => reload(el, () => renderWebhooks(el, message))));
    return;
  }
  const [schema, { webhooks }] = loaded;
  const redraw = (/** @type {string} */ text = "") => reload(el, () => renderWebhooks(el, text));
  const add = () => void createHook(schema).catch((e) => showError(t("webhooks.loadFailed", { reason: errorText(e) })));
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.webhooks")),
      h("div", { class: "ct-admin__actions" }, button(t("webhooks.add"), add, "ct-button--primary")),
    ),
    h("p", { class: "ct-muted" }, t("webhooks.intro")),
    message ? h("p", { role: "status" }, message) : null,
    webhooks.length === 0
      ? h("div", { class: "ct-webhooks__empty" }, h("p", {}, t("webhooks.none")), h("p", { class: "ct-muted" }, t("webhooks.noneExamples")), button(t("webhooks.add"), add))
      : h(
          "ul",
          { class: "ct-list ct-webhooks__list" },
          webhooks.map((hook) => {
            const status = hookStatus(hook);
            const why = whyText(hook);
            return h(
              "li",
              { class: "ct-list__item ct-admin__item ct-webhooks__item", "data-hook": hook.key },
              h(
                "div",
                { class: "ct-admin__main ct-webhooks__main" },
                h("a", { class: "ct-admin__name", href: hookPath(hook.key) }, hook.name),
                badge(t(status.badge), status.tone),
                h("span", { class: "ct-muted ct-webhooks__host" }, urlHost(hook.url)),
                h("span", { class: "ct-muted ct-admin__choices" }, t("webhooks.summary", { types: typeNames(schema, hook.definition.types), ops: opNames(hook.definition.ops) })),
                why ? h("span", { class: "ct-admin__choices ct-webhooks__why", role: "note" }, why) : null,
              ),
              h(
                "div",
                { class: "ct-admin__actions" },
                h("a", { class: "ct-button", href: hookPath(hook.key) }, t("webhooks.open")),
                h(
                  "button",
                  {
                    type: "button",
                    class: "ct-button",
                    onclick: (e) => {
                      /** @type {HTMLButtonElement} */ (e.currentTarget).disabled = true;
                      void api("POST", `/webhooks/${hook.key}/${hook.enabled ? "disable" : "enable"}`).then(
                        () => redraw(t(hook.enabled ? "webhooks.disabled" : "webhooks.enabled", { name: hook.name })),
                        (err) => redraw(errorText(err)),
                      );
                    },
                  },
                  hook.enabled ? t("webhooks.disable") : t("webhooks.enable"),
                ),
              ),
            );
          }),
        ),
  );
}

/**
 * Creates a hook: the editor, then the secret shown once, then the hook's page, which offers the test (saving does not
 * send one: a typo should not knock on someone's server, ADR-0091).
 * @param {Schema} schema
 */
async function createHook(schema) {
  /** @type {{ webhook: Hook, secret: string } | null} */
  let created = null;
  const ok = await editHook(schema, null, (out) => (created = out));
  const out = /** @type {{ webhook: Hook, secret: string } | null} */ (created);
  if (!ok || !out) return;
  await showSecretOnce(t("webhooks.secretTitle", { name: out.webhook.name }), out.secret, t("webhooks.secretNote"));
  flash = t("webhooks.created");
  navigate(hookPath(out.webhook.key));
}

// --- A hook's page -------------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {string} key
 * @param {string} [message]
 */
export async function renderWebhook(el, key, message = "") {
  forgetSchema();
  message ||= takeFlash();
  const back = h("a", { class: "ct-link ct-webhooks__back", href: base }, t("webhooks.back"));
  /** @type {[Schema, { webhook: Hook }]} */
  let loaded;
  try {
    loaded = await Promise.all([loadSchema(), /** @type {Promise<{ webhook: Hook }>} */ (api("GET", `/webhooks/${encodeURIComponent(key)}`))]);
  } catch (e) {
    const gone = e instanceof ApiError && e.status === 404;
    render(
      el,
      back,
      h("p", { class: gone ? "" : "ct-form__error", role: "alert" }, gone ? t("webhooks.notFound", { key }) : errorText(e)),
      gone ? null : button(t("record.retry"), () => reload(el, () => renderWebhook(el, key, message))),
    );
    return;
  }
  const [schema, { webhook: hook }] = loaded;
  document.title = `${hook.name} · ${t("admin.webhooks")} · ${t("app.name")}`;
  const redraw = (/** @type {string} */ text = "") => reload(el, () => renderWebhook(el, key, text));
  const status = hookStatus(hook);
  const why = whyText(hook);
  const note = h("p", { role: "status", class: "ct-webhooks__message" }, message);

  /**
   * Runs an action from a button: the button is held while it runs, the page is drawn anew with the outcome.
   * @param {Event} e
   * @param {() => Promise<string>} run resolves with the message to show
   */
  const act = (e, run) => {
    const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
    b.disabled = true;
    run().then(
      (text) => redraw(text),
      (err) => {
        b.disabled = false;
        note.className = "ct-form__error ct-webhooks__message";
        note.setAttribute("role", "alert");
        note.textContent = errorText(err);
      },
    );
  };

  const test = testPanel(hook);
  const log = deliveryLog(schema, hook);
  test.onSent = () => log.refresh();

  render(
    el,
    back,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title ct-webhooks__title" }, hook.name, " ", badge(t(status.badge), status.tone)),
      h(
        "div",
        { class: "ct-admin__actions" },
        button(t("webhooks.test"), () => test.send(), "ct-button--primary"),
        button(t("admin.edit"), () =>
          void editHook(schema, hook, null).then(
            (ok) => ok && redraw(t("webhooks.saved")),
            (e) => showError(t("webhooks.loadFailed", { reason: errorText(e) })),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            class: "ct-button",
            onclick: (e) => act(e, () => api("POST", `/webhooks/${hook.key}/${hook.enabled ? "disable" : "enable"}`).then(() => t(hook.enabled ? "webhooks.disabled" : "webhooks.enabled", { name: hook.name }))),
          },
          hook.enabled ? t("webhooks.disable") : t("webhooks.enable"),
        ),
        button(t("webhooks.rotate"), () => void rotate(hook).then((ok) => ok && redraw(t("webhooks.rotated")))),
        button(t("webhooks.delete"), () =>
          void confirmAction(t("webhooks.deleteTitle", { name: hook.name }), t("webhooks.deleteText"), t("webhooks.delete"), () => api("DELETE", `/webhooks/${hook.key}`)).then((ok) => {
            if (!ok) return;
            flash = t("webhooks.deleted", { name: hook.name });
            navigate(base);
          }),
        ),
      ),
    ),
    note,
    why ? h("p", { class: "ct-webhooks__why", role: "note" }, why) : null,
    hook.description ? h("p", { class: "ct-muted" }, hook.description) : null,
    summary(schema, hook),
    test.element,
    verifyHelp(),
    log.element,
  );
  void log.refresh();
}

/**
 * What the hook sends, where and as whom.
 * @param {Schema} schema
 * @param {Hook} hook
 */
function summary(schema, hook) {
  const d = hook.definition;
  /** @type {[string, import("../lib/dom.js").Child | import("../lib/dom.js").Child[]][]} */
  const rows = [
    [t("webhooks.url"), h("code", { class: "ct-webhooks__url" }, hook.url)],
    [
      t("webhooks.runAs"),
      hook.runAs
        ? [
            h("a", { class: "ct-link", href: `/admin/users/${hook.runAs.id}` }, `${hook.runAs.name} (${hook.runAs.login})`),
            hook.runAs.active ? null : " ",
            hook.runAs.active ? null : badge(t("webhooks.userInactive"), "danger"),
            hook.runAs.admin ? h("p", { class: "ct-webhooks__warn", role: "note" }, t("webhooks.adminWarning")) : null,
          ]
        : badge(t("webhooks.userDeleted"), "danger"),
    ],
    [t("webhooks.types"), typeNames(schema, d.types)],
    [t("webhooks.ops"), opNames(d.ops)],
  ];
  if (d.fields?.length) {
    const label = (/** @type {string} */ k) => d.types.map((ty) => entityType(schema, ty)?.fields.find((f) => f.key === k)?.label).find(Boolean) ?? k;
    rows.push([t("webhooks.fields"), d.fields.map(label).join(", ")]);
  }
  for (const [type, f] of Object.entries(d.filter ?? {})) {
    if (!f) continue;
    rows.push([t("webhooks.filterOf", { type: entityType(schema, type)?.labelPlural ?? type }), conditionText(schema, type, f, (field) => choicesOf(schema, field))]);
  }
  rows.push([t("webhooks.projects"), d.projects?.length ? h("span", { class: "ct-webhooks__projects", "data-projects": d.projects.join(",") }, d.projects.map((p) => `#${p}`).join(", ")) : t("webhooks.allProjects")]);
  rows.push([t("webhooks.payload"), d.include_record === false ? t("webhooks.eventOnly") : t("webhooks.withRecord")]);
  rows.push([t("webhooks.key"), h("code", {}, hook.key)]);
  if (hook.rotation) rows.push([t("webhooks.secret"), t("webhooks.rotating", { until: formatDateTime(hook.rotation.until) })]);
  const dl = h("dl", { class: "ct-webhooks__summary" }, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  // Project names come from a query; the ids stand in until they arrive.
  if (d.projects?.length)
    void loadProjects()
      .then((projects) => {
        const names = new Map(projects.map((p) => [p.id, p.name]));
        const span = dl.querySelector(".ct-webhooks__projects");
        if (span) span.textContent = (d.projects ?? []).map((p) => names.get(p) ?? `#${p}`).join(", ");
      })
      .catch(() => {});
  return dl;
}

/**
 * Rotates the secret after asking; shows the new one once.
 * @param {Hook} hook
 * @returns {Promise<boolean>}
 */
async function rotate(hook) {
  /** @type {string | null} */
  let secret = null;
  const ok = await confirmAction(t("webhooks.rotateTitle", { name: hook.name }), t("webhooks.rotateText"), t("webhooks.rotate"), async () => {
    secret = /** @type {{ secret: string }} */ (await api("POST", `/webhooks/${hook.key}/rotate-secret`)).secret;
  });
  if (!ok || secret === null) return false;
  await showSecretOnce(t("webhooks.secretTitle", { name: hook.name }), secret, t("webhooks.secretRotatedNote"));
  return true;
}

/**
 * "Send test": a ping with the hook's signature, the receiver's answer shown as it came (ADR-0091 "Test send").
 * @param {Hook} hook
 */
function testPanel(hook) {
  const out = h("div", { class: "ct-webhooks__test-out", "aria-live": "polite" });
  const panel = h("section", { class: "ct-webhooks__test", hidden: true, "aria-label": t("webhooks.testTitle") }, h("h3", { class: "ct-admin__subtitle" }, t("webhooks.testTitle")), out);
  let sending = false;
  const self = {
    element: panel,
    /** Called once a test was sent, answered or not: it is in the log. */
    onSent: () => {},
    send: async () => {
      if (sending) return;
      sending = true;
      panel.hidden = false;
      // The panel says it is sending at once only when the answer takes a while.
      const slow = setTimeout(() => render(out, h("p", { class: "ct-muted", role: "status" }, t("webhooks.sending", { host: urlHost(hook.url) }))), QUIET_MS);
      render(out, h("p", { class: "ct-muted ct-webhooks__pressed" }, "…"));
      try {
        const r = /** @type {{ delivery: string, result: TestResult }} */ (await api("POST", `/webhooks/${hook.key}/test`));
        clearTimeout(slow);
        render(out, testResult(r.result));
        self.onSent();
      } catch (e) {
        clearTimeout(slow);
        render(out, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)));
      } finally {
        sending = false;
        panel.scrollIntoView?.({ block: "nearest" });
      }
    },
  };
  return self;
}

/** @param {TestResult} r */
function testResult(r) {
  const outcome = attemptOutcome(r);
  const ok = outcome.ok;
  return h(
    "div",
    {},
    h(
      "p",
      { role: "status", class: ok ? "ct-webhooks__ok" : "ct-form__error" },
      typeof r.status === "number"
        ? t(ok ? "webhooks.testOk" : "webhooks.testRefused", { status: r.status, ms: r.ms })
        : t("webhooks.testNoAnswer", { reason: t(outcome.key ?? "webhooks.error.other"), ms: r.ms }),
    ),
    r.detail ? h("p", { class: "ct-muted" }, r.detail) : null,
    r.body ? h("pre", { class: "ct-webhooks__body" }, prettyBody(r.body)) : null,
    ok ? null : h("p", { class: "ct-form__hint ct-muted" }, t("webhooks.testHint")),
  );
}

/** How a receiver checks the signature (ADR-0091 "Signing"), Node and Python. */
function verifyHelp() {
  const node = `import crypto from "node:crypto";

// header: the Coreline-Signature header; body: the raw request body (a string)
function verify(header, body, secret) {
  const parts = header.split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(\`\${t}.\${body}\`).digest();
  return parts.some(([k, v]) => k === "v1" && v.length === 64 &&
    crypto.timingSafeEqual(Buffer.from(v, "hex"), expected));
}`;
  const python = `import hashlib, hmac, time

def verify(header: str, body: bytes, secret: str) -> bool:
    parts = [p.split("=", 1) for p in header.split(",")]
    t = next((v for k, v in parts if k == "t"), None)
    if t is None or abs(time.time() - int(t)) > 300:
        return False
    expected = hmac.new(secret.encode(), t.encode() + b"." + body, hashlib.sha256).hexdigest()
    return any(k == "v1" and hmac.compare_digest(v, expected) for k, v in parts)`;
  return h(
    "details",
    { class: "ct-webhooks__verify" },
    h("summary", {}, t("webhooks.verifyTitle")),
    h("p", { class: "ct-muted" }, t("webhooks.verifyText")),
    h("p", { class: "ct-label" }, "Node.js"),
    h("pre", { class: "ct-webhooks__body" }, node),
    h("p", { class: "ct-label" }, "Python"),
    h("pre", { class: "ct-webhooks__body" }, python),
  );
}

// --- The delivery log ----------------------------------------------------------------------------

/**
 * A hook's deliveries, newest first, filtered by state, with more on request; a row opens its details.
 * @param {Schema} schema
 * @param {Hook} hook
 */
function deliveryLog(schema, hook) {
  const list = h("ol", { class: "ct-list ct-webhooks__deliveries" });
  const state = h("p", { class: "ct-muted", role: "status" }, t("app.loading"));
  const more = h("button", { type: "button", class: "ct-button", hidden: true }, t("webhooks.more"));
  const filter = /** @type {HTMLSelectElement} */ (
    h(
      "select",
      { class: "ct-input", id: "ct-webhooks-state", "aria-label": t("webhooks.filterState") },
      h("option", { value: "" }, t("webhooks.allStates")),
      DELIVERY_STATES.map((s) => h("option", { value: s }, t(`webhooks.deliveryState.${s}`))),
    )
  );
  /** @type {string | null} */
  let next = null;
  /** The latest load: an answer to an earlier one (the filter changed meanwhile) is dropped. */
  let current = 0;
  /** Rows by delivery id, so a delivery read again in its dialog updates its row. @type {Map<string, HTMLElement>} */
  const rows = new Map();

  /** @param {Delivery} d */
  const row = (d) => {
    const st = deliveryStatus(d, Date.now(), hook.enabled);
    const params = { ...st.params };
    if (typeof params.at === "string" && params.at) params.at = formatDateTime(params.at);
    const type = d.type ? entityType(schema, d.type) : undefined;
    const what = d.op === "ping" ? t("webhooks.ping") : `${type?.label ?? d.type ?? ""} ${d.recordId ?? ""} · ${t(`webhooks.op.${d.op}`)}`;
    const outcome = d.last ? attemptOutcome(d.last) : null;
    const li = h(
      "li",
      { class: "ct-list__item ct-webhooks__delivery", "data-delivery": d.id },
      h(
        "button",
        { type: "button", class: "ct-webhooks__delivery-open", "aria-label": t("webhooks.openDelivery", { what }), onclick: () => void openDelivery(schema, hook, d.id, (fresh) => replace(fresh)) },
        badge(t(st.key, params), st.tone),
        h("span", { class: "ct-webhooks__what" }, what),
        h("time", { class: "ct-muted ct-num", datetime: d.createdAt }, formatDateTime(d.createdAt)),
        d.last && outcome
          ? h("span", { class: outcome.ok ? "ct-muted ct-num" : "ct-webhooks__fail ct-num" }, `${outcome.text ?? t(outcome.key ?? "webhooks.error.other")} · ${t("webhooks.ms", { ms: d.last.ms })}`)
          : null,
        d.attempts > 1 ? h("span", { class: "ct-muted" }, t("webhooks.attempts", { count: d.attempts })) : null,
      ),
    );
    rows.set(d.id, li);
    return li;
  };
  /** @param {Delivery} d */
  const replace = (d) => {
    const old = rows.get(d.id);
    if (old?.isConnected) old.replaceWith(row(d));
  };

  const load = async (/** @type {boolean} */ fresh) => {
    const mine = ++current;
    if (fresh) next = null;
    // A known list stays while it is read again (docs/ui-states.md rule 9); only an empty one says it is loading.
    state.hidden = list.childElementCount > 0;
    if (!state.hidden) state.textContent = t("app.loading");
    more.hidden = true;
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (filter.value) q.set("state", filter.value);
      if (!fresh && next) q.set("before", next);
      const r = /** @type {{ deliveries: Delivery[], nextBefore: string | null }} */ (await api("GET", `/webhooks/${hook.key}/deliveries?${q}`));
      if (mine !== current) return;
      if (fresh) {
        rows.clear();
        render(list);
      }
      next = r.nextBefore;
      list.append(...r.deliveries.map(row));
      state.hidden = list.childElementCount > 0;
      state.textContent = filter.value ? t("webhooks.noDeliveriesState") : t("webhooks.noDeliveries");
      more.hidden = !next;
    } catch (e) {
      if (mine !== current) return;
      state.hidden = false;
      render(state, h("span", { class: "ct-form__error", role: "alert" }, errorText(e)), " ", button(t("record.retry"), () => void load(fresh), "ct-button--quiet"));
    }
  };
  more.addEventListener("click", () => void load(false));
  filter.addEventListener("change", () => {
    render(list);
    void load(true);
  });
  const refresh = button(t("webhooks.refresh"), () => void load(true), "ct-button--quiet");
  return {
    element: h(
      "section",
      { class: "ct-webhooks__log", "aria-labelledby": "ct-webhooks-log-title" },
      h(
        "div",
        { class: "ct-admin__bar" },
        h("h3", { class: "ct-admin__subtitle", id: "ct-webhooks-log-title" }, t("webhooks.deliveries")),
        h("div", { class: "ct-admin__actions" }, filter, refresh),
      ),
      h("p", { class: "ct-muted" }, t("webhooks.deliveriesIntro")),
      list,
      state,
      more,
    ),
    refresh: () => load(true),
  };
}

/**
 * One delivery: its state, every attempt, the request and the answers, and "Redeliver". While the delivery is about
 * to be tried it is read again, so "Queued" turns into the answer without a reload.
 * @param {Schema} schema
 * @param {Hook} hook
 * @param {string} id
 * @param {(d: Delivery) => void} changed the list's row follows
 */
async function openDelivery(schema, hook, id, changed) {
  const dialog = h("dialog", { class: "ct-dialog ct-webhooks__dialog", "aria-label": t("webhooks.deliveryTitle") });
  const body = h("div", { class: "ct-dialog__body" }, h("p", { class: "ct-muted", role: "status" }, t("app.loading")));
  const redeliver = h("button", { type: "button", class: "ct-button ct-button--primary", hidden: true }, t("webhooks.redeliver"));
  const note = h("p", { class: "ct-webhooks__message", role: "status" });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {DeliveryDetail | null} */
  let shown = null;

  const draw = (/** @type {DeliveryDetail} */ d) => {
    shown = d;
    const now = Date.now();
    const st = deliveryStatus(d, now, hook.enabled);
    const params = { ...st.params };
    if (typeof params.at === "string" && params.at) params.at = formatDateTime(params.at);
    const type = d.type ? entityType(schema, d.type) : undefined;
    redeliver.hidden = d.op === "ping" || d.state === "cancelled";
    redeliver.disabled = d.state === "pending";
    render(
      body,
      h("p", {}, badge(t(st.key, params), st.tone)),
      waitingForWorker(d, now, hook.enabled) ? h("p", { class: "ct-webhooks__warn", role: "note" }, t("webhooks.workerHint")) : null,
      d.state === "pending" && !hook.enabled ? h("p", { class: "ct-muted", role: "note" }, t("webhooks.pausedHint")) : null,
      note,
      h(
        "dl",
        { class: "ct-webhooks__summary" },
        h("dt", {}, t("webhooks.event")),
        h(
          "dd",
          {},
          d.op === "ping"
            ? t("webhooks.ping")
            : [
                d.type && d.recordId !== null && type ? h("a", { class: "ct-link", href: recordHref(schema, { type: d.type, id: d.recordId }) }, `${type.label} ${d.recordId}`) : `${d.type ?? ""} ${d.recordId ?? ""}`,
                ` · ${t(`webhooks.op.${d.op}`)}`,
                d.seq !== null ? h("span", { class: "ct-muted" }, ` · ${t("webhooks.seq", { seq: d.seq })}`) : null,
              ],
        ),
        h("dt", {}, t("webhooks.deliveryId")),
        h("dd", {}, h("code", { class: "ct-webhooks__url" }, d.id)),
        h("dt", {}, t("webhooks.createdAt")),
        h("dd", {}, formatDateTime(d.createdAt)),
        h("dt", {}, t("webhooks.attemptsLabel")),
        h("dd", {}, String(d.attempts)),
      ),
      h("h3", { class: "ct-admin__subtitle" }, t("webhooks.attemptsTitle")),
      d.log.length
        ? h(
            "ol",
            { class: "ct-list ct-webhooks__attempts", reversed: true },
            [...d.log].reverse().map((a) => attemptRow(a)),
          )
        : h("p", { class: "ct-muted" }, t("webhooks.noAttempts")),
      h("h3", { class: "ct-admin__subtitle" }, t("webhooks.request")),
      d.request ? h("pre", { class: "ct-webhooks__body" }, prettyBody(d.request)) : h("p", { class: "ct-muted" }, t("webhooks.noRequest")),
    );
  };

  /** Reads the delivery again while it is pending and due within a few seconds (or overdue). */
  const schedule = () => {
    clearTimeout(timer);
    const d = shown;
    // A turned-off hook's deliveries are not sent: nothing to wait for.
    if (!d || d.state !== "pending" || !dialog.open || !hook.enabled) return;
    const due = d.nextAttemptAt ? new Date(d.nextAttemptAt).getTime() - Date.now() : 0;
    if (due > 15_000) return;
    timer = setTimeout(() => void fetchOnce(), POLL_MS);
  };
  const fetchOnce = async () => {
    try {
      const r = /** @type {{ delivery: DeliveryDetail }} */ (await api("GET", `/webhooks/deliveries/${id}`));
      if (!dialog.open) return;
      // "Queued again" has been answered: the state and the newest attempt say how.
      if (r.delivery.state !== "pending") note.textContent = "";
      draw(r.delivery);
      changed(r.delivery);
    } catch (e) {
      if (!dialog.open) return;
      if (!shown) render(body, h("p", { class: "ct-form__error", role: "alert" }, errorText(e)), button(t("record.retry"), () => void fetchOnce(), "ct-button--quiet"));
      // A failed re-read keeps what is shown; the next one may answer.
    }
    schedule();
  };

  redeliver.addEventListener("click", async () => {
    redeliver.disabled = true;
    note.className = "ct-webhooks__message";
    note.textContent = "";
    try {
      const r = /** @type {{ delivery: DeliveryDetail }} */ (await api("POST", `/webhooks/deliveries/${id}/redeliver`));
      // The answer may not carry the log: what was shown keeps it until the next read.
      const merged = { ...(shown ?? r.delivery), ...r.delivery, log: r.delivery.log ?? shown?.log ?? [], request: r.delivery.request ?? shown?.request ?? null };
      draw(merged);
      changed(merged);
      note.textContent = t("webhooks.redelivered");
      schedule();
    } catch (e) {
      redeliver.disabled = shown?.state === "pending";
      note.className = "ct-form__error ct-webhooks__message";
      note.textContent = errorText(e);
    }
  });

  render(
    dialog,
    h("h2", { class: "ct-dialog__title" }, t("webhooks.deliveryTitle")),
    body,
    h("div", { class: "ct-dialog__actions" }, redeliver, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.close"))),
  );
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  await fetchOnce();
}

/** @param {Attempt} a */
function attemptRow(a) {
  const outcome = attemptOutcome(a);
  return h(
    "li",
    { class: "ct-list__item ct-webhooks__attempt" },
    h(
      "div",
      { class: "ct-admin__main" },
      h("span", { class: outcome.ok ? "ct-badge ct-badge--on" : "ct-badge ct-badge--danger" }, outcome.text ?? t(outcome.key ?? "webhooks.error.other")),
      h("time", { class: "ct-muted ct-num", datetime: a.at }, formatDateTime(a.at)),
      h("span", { class: "ct-muted ct-num" }, t("webhooks.ms", { ms: a.ms })),
      typeof a.retryAfter === "number" ? h("span", { class: "ct-muted" }, t("webhooks.retryAfter", { s: a.retryAfter })) : null,
    ),
    a.detail ? h("p", { class: "ct-muted ct-webhooks__detail" }, a.detail) : null,
    a.body ? h("pre", { class: "ct-webhooks__body" }, prettyBody(a.body)) : null,
  );
}

// --- The editor ----------------------------------------------------------------------------------

/**
 * Opens the editor; resolves true once saved. A new hook's answer (with its secret) goes to `onCreated`.
 * @param {Schema} schema
 * @param {Hook | null} hook
 * @param {((out: { webhook: Hook, secret: string }) => void) | null} onCreated
 * @returns {Promise<boolean>}
 */
async function editHook(schema, hook, onCreated) {
  const [projects, users] = await Promise.all([
    loadProjects().catch(() => []),
    /** @type {Promise<UserOption[]>} */ (api("GET", "/admin/users").then((/** @type {{ users: UserOption[] }} */ d) => d.users)),
  ]);
  const editor = definitionEditor(schema, hook?.definition ?? emptyHookDefinition(), projects);

  const urlError = h("p", { class: "ct-form__error ct-webhooks__inline", role: "alert" });
  const url = /** @type {HTMLInputElement} */ (h("input", { class: "ct-input ct-input--code", id: "ct-form-url", type: "url", required: true, inputmode: "url", autocomplete: "off", spellcheck: "false", placeholder: "https://", value: hook?.url ?? "" }));
  const runAsError = h("p", { class: "ct-form__error ct-webhooks__inline", role: "alert" });
  const adminWarning = h("p", { class: "ct-webhooks__warn", role: "note", hidden: true }, t("webhooks.adminWarning"));
  const choosable = users.filter((u) => u.active || u.id === hook?.runAs?.id);
  const runAs = /** @type {HTMLSelectElement} */ (
    h(
      "select",
      { class: "ct-input", id: "ct-form-run_as", required: true },
      h("option", { value: "" }, t("webhooks.chooseUser")),
      choosable.map((u) =>
        h(
          "option",
          { value: String(u.id), selected: u.id === hook?.runAs?.id },
          `${u.name} (${u.login})${u.isAdmin ? ` · ${t("webhooks.adminUser")}` : ""}${u.active ? "" : ` · ${t("webhooks.userInactive")}`}`,
        ),
      ),
    )
  );
  const showAdmin = () => (adminWarning.hidden = !users.find((u) => String(u.id) === runAs.value)?.isAdmin);
  runAs.addEventListener("change", () => {
    showAdmin();
    runAsError.textContent = "";
    runAs.removeAttribute("aria-invalid");
  });
  url.addEventListener("input", () => {
    urlError.textContent = "";
    url.removeAttribute("aria-invalid");
  });
  showAdmin();

  const setInline = (/** @type {Map<string, string[]>} */ errors) => {
    urlError.textContent = (errors.get("url") ?? []).join(" ");
    runAsError.textContent = (errors.get("run_as") ?? []).join(" ");
    url.toggleAttribute("aria-invalid", errors.has("url"));
    runAs.toggleAttribute("aria-invalid", errors.has("run_as"));
    editor.showErrors(errors);
  };

  const start = JSON.stringify(editor.peek());
  return openForm({
    keepEdits: { dirty: () => JSON.stringify(editor.peek()) !== start },
    title: hook ? t("webhooks.editTitle", { name: hook.name }) : t("webhooks.addTitle"),
    columns: false,
    fields: [
      { key: "name", label: t("webhooks.name"), type: "text", required: true, value: hook?.name ?? "", placeholder: t("webhooks.namePlaceholder") },
      hook
        ? { key: "key", label: t("webhooks.key"), type: "text", value: hook.key, disabled: true, code: true }
        : { key: "key", label: t("webhooks.key"), type: "text", value: "", code: true, hint: t("webhooks.keyHint") },
      { key: "url", label: t("webhooks.url"), type: "custom", element: h("div", { class: "ct-webhooks__control" }, url, urlError), read: () => url.value.trim(), hint: t("webhooks.urlHint") },
      {
        key: "run_as",
        label: t("webhooks.runAs"),
        type: "custom",
        element: h("div", { class: "ct-webhooks__control" }, runAs, adminWarning, runAsError),
        read: () => Number(runAs.value),
        hint: t("webhooks.runAsHint"),
      },
      { key: "description", label: t("webhooks.description"), type: "textarea", value: hook?.description ?? "" },
      ...(hook ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "enabled", label: t("webhooks.enabledNow"), type: "checkbox", value: true })]),
      { key: "definition", label: t("webhooks.definition"), type: "rows", element: editor.element, read: () => editor.read() },
    ],
    submitLabel: hook ? t("form.save") : t("webhooks.create"),
    submit: async (v) => {
      setInline(new Map());
      const name = String(v.name).trim();
      const definition = /** @type {HookDefinition} */ (v.definition);
      /** @type {Map<string, string[]>} */
      const local = new Map();
      if (!definition.types.length) local.set("types", [t("webhooks.needType")]);
      if (!definition.ops.length) local.set("ops", [t("webhooks.needOp")]);
      if (!v.run_as) local.set("run_as", [t("webhooks.needUser")]);
      if (local.size) {
        setInline(local);
        throw new FormError(t("webhooks.fixErrors"));
      }
      try {
        if (hook) {
          await api("PATCH", `/webhooks/${hook.key}`, { version: hook.version, name, description: String(v.description), url: v.url, run_as: v.run_as, definition });
        } else {
          const key = String(v.key).trim() || keyFromName(name);
          if (!key) throw new FormError(t("webhooks.keyNeeded"));
          const out = /** @type {{ webhook: Hook, secret: string }} */ (
            await api("POST", "/webhooks", { key, name, description: String(v.description), url: v.url, run_as: v.run_as, definition, enabled: Boolean(v.enabled) })
          );
          onCreated?.(out);
        }
      } catch (e) {
        const errors = e instanceof ApiError ? errorsByPart(e.details) : new Map();
        if (!errors.size) throw e;
        setInline(errors);
        throw new FormError(t("webhooks.fixErrors"));
      }
    },
  });
}

/**
 * The definition: types, event kinds, changed fields, a filter per type, projects, the record in the payload. Errors
 * from the server show beside the part they point at.
 * @param {Schema} schema
 * @param {HookDefinition} initial
 * @param {{ id: number, name: string }[]} projects
 * @returns {{ element: HTMLElement, read: () => HookDefinition, peek: () => unknown, showErrors: (errors: Map<string, string[]>) => void }}
 */
function definitionEditor(schema, initial, projects) {
  const d = /** @type {HookDefinition} */ (structuredClone({ ...emptyHookDefinition(), ...initial }));
  const box = h("div", { class: "ct-form__rows ct-webhooks__editor" });
  /** @type {Map<string, string[]>} */
  let errors = new Map();
  /** Pickers left open, by name: drawing the editor again (a type ticked) keeps them open. */
  const openPickers = new Set();

  /** @param {string} key */
  const errorLine = (key) => {
    const list = errors.get(key);
    return list?.length ? h("p", { class: "ct-form__error ct-webhooks__inline", role: "alert" }, list.join(" ")) : null;
  };

  /**
   * A compact multiple choice: the chosen names, or `none` until some are chosen.
   * @template {string | number} V
   * @param {string} name names the picker, so it stays open and keeps focus when the editor is drawn again
   * @param {{ value: V, label: string }[]} options
   * @param {V[]} chosen
   * @param {string} none
   * @param {(values: V[]) => void} set
   */
  const picker = (name, options, chosen, none, set) => {
    const picked = new Set(chosen);
    const text = () => (picked.size ? options.filter((o) => picked.has(o.value)).map((o) => o.label).join(", ") : none);
    const summary = h("summary", {}, text());
    return h(
      "details",
      {
        class: "ct-automation__picker",
        open: openPickers.has(name),
        ontoggle: (e) => (/** @type {HTMLDetailsElement} */ (e.currentTarget).open ? openPickers.add(name) : openPickers.delete(name)),
      },
      summary,
      h(
        "div",
        { class: "ct-automation__checks" },
        options.map((o) =>
          h(
            "label",
            { class: "ct-check" },
            h("input", {
              type: "checkbox",
              checked: picked.has(o.value),
              "data-focus": `${name}:${o.value}`,
              onchange: (e) => {
                if (/** @type {HTMLInputElement} */ (e.target).checked) picked.add(o.value);
                else picked.delete(o.value);
                set(options.filter((x) => picked.has(x.value)).map((x) => x.value));
                summary.textContent = text();
              },
            }),
            o.label,
          ),
        ),
      ),
    );
  };

  const draw = () => {
    // The box is drawn anew: the control that had focus gets it back.
    const focused = box.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.focus : undefined;
    paint();
    if (focused) /** @type {HTMLElement | null} */ (box.querySelector(`[data-focus="${CSS.escape(focused)}"]`))?.focus();
  };

  const paint = () => {
    const chosenTypes = d.types.map((k) => entityType(schema, k)).filter((x) => x !== undefined);
    // Fields of the chosen types, once per key (a key shared by two types counts for both, as the server reads it).
    /** @type {Map<string, Field>} */
    const fieldsByKey = new Map();
    for (const ty of chosenTypes) for (const f of ty.fields) if (!f.computed && !fieldsByKey.has(f.key)) fieldsByKey.set(f.key, f);
    const scoped = chosenTypes.some((x) => x.projectScoped);
    render(
      box,
      formSection(t("webhooks.types"), [
        h("p", { class: "ct-form__hint ct-muted" }, t("webhooks.typesHint")),
        picker(
          "types",
          schema.entityTypes.map((x) => ({ value: x.key, label: x.labelPlural })),
          d.types,
          t("webhooks.noType"),
          (keys) => {
            d.types = keys;
            errors.delete("types");
            draw();
          },
        ),
        errorLine("types"),
      ], { className: "ct-webhooks__part" }),
      formSection(t("webhooks.ops"), [
        h(
          "div",
          { class: "ct-webhooks__ops" },
          HOOK_OPS.map((op) =>
            h(
              "label",
              { class: "ct-check" },
              h("input", {
                type: "checkbox",
                checked: d.ops.includes(op),
                "data-focus": `ops:${op}`,
                onchange: (e) => {
                  const on = /** @type {HTMLInputElement} */ (e.target).checked;
                  d.ops = HOOK_OPS.filter((o) => (o === op ? on : d.ops.includes(o)));
                  errors.delete("ops");
                  draw();
                },
              }),
              t(`webhooks.op.${op}`),
            ),
          ),
        ),
        errorLine("ops"),
        d.ops.includes("update") && fieldsByKey.size
          ? h(
              "div",
              { class: "ct-webhooks__fields" },
              h("span", { class: "ct-label" }, t("webhooks.fields")),
              picker("fields", [...fieldsByKey.values()].map((f) => ({ value: f.key, label: f.label })), d.fields ?? [], t("webhooks.anyField"), (keys) => (d.fields = keys.length ? keys : null)),
            )
          : null,
        errorLine("fields"),
      ], { className: "ct-webhooks__part" }),
      chosenTypes.length
        ? formSection(t("webhooks.filter"), [
            h("p", { class: "ct-form__hint ct-muted" }, t("webhooks.filterHint")),
            ...chosenTypes.map((ty) => {
              const f = d.filter?.[ty.key] ?? null;
              return h(
                "div",
                { class: "ct-webhooks__filter", "data-type": ty.key },
                h("span", { class: "ct-webhooks__filter-type" }, ty.labelPlural),
                h("span", { class: f ? "ct-automation__filter" : "ct-muted" }, f ? conditionText(schema, ty.key, f, (field) => choicesOf(schema, field)) : t("webhooks.everyRecord")),
                h(
                  "span",
                  { class: "ct-automation__inline" },
                  button(f ? t("webhooks.editFilter") : t("webhooks.addFilter"), async () => {
                    const next = await editFilter({ schema, type: ty, filter: f });
                    if (next === undefined) return;
                    d.filter = { ...d.filter, [ty.key]: next };
                    errors.delete(`filter:${ty.key}`);
                    draw();
                  }, "ct-button--quiet"),
                  f
                    ? button(t("webhooks.clearFilter"), () => {
                        d.filter = { ...d.filter, [ty.key]: null };
                        draw();
                      }, "ct-button--quiet")
                    : null,
                ),
                errorLine(`filter:${ty.key}`),
              );
            }),
            errorLine("filter"),
          ], { className: "ct-webhooks__part" })
        : null,
      scoped && projects.length
        ? formSection(t("webhooks.projects"), [
            picker("projects", projects.map((p) => ({ value: p.id, label: p.name })), d.projects ?? [], t("webhooks.allProjects"), (ids) => (d.projects = ids.length ? ids : null)),
            errorLine("projects"),
          ], { className: "ct-webhooks__part" })
        : errorLine("projects"),
      formSection(t("webhooks.payload"), [
        h(
          "label",
          { class: "ct-check" },
          h("input", { type: "checkbox", checked: d.include_record !== false, onchange: (e) => (d.include_record = /** @type {HTMLInputElement} */ (e.target).checked) }),
          t("webhooks.includeRecord"),
        ),
        h("p", { class: "ct-form__hint ct-muted" }, t("webhooks.includeRecordHint")),
        errorLine("include_record"),
        errorLine("definition"),
      ], { className: "ct-webhooks__part" }),
    );
  };
  draw();
  return {
    element: box,
    read: () => cleanDefinition(d),
    peek: () => cleanDefinition(d),
    showErrors: (next) => {
      errors = new Map(next);
      draw();
    },
  };
}
