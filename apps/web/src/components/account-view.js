// Pieces shared by "My account" and the administrators' account page (ADR-0054): the account's system fields, its
// sessions and API keys, the new-password inputs with the rule, and the dialog that shows a secret once.

import { MIN_PASSWORD_LENGTH, passwordProblem } from "/shared/accounts.ts";
import { t } from "../i18n/index.js";
import { deviceName, newPasswordError, passwordStateKey, temporaryExpiry } from "../lib/account.js";
import { h, render } from "../lib/dom.js";
import { formatDateTime } from "../lib/format.js";
import { errorText, FormError } from "../lib/form.js";

/**
 * @typedef {import("../lib/account.js").Account} Account
 * @typedef {import("../lib/account.js").Session} Session
 * @typedef {import("../lib/account.js").ApiKey} ApiKey
 */

/** @param {string | null} iso */
const when = (iso) => (iso ? formatDateTime(iso) : t("account.never"));

/** The password rule as people read it; the server enforces the same (packages/shared/src/accounts.ts). */
export const passwordRule = () => t("account.rule", { min: MIN_PASSWORD_LENGTH });

/**
 * The account's system fields as a list of terms.
 * @param {Account} account
 */
export function accountFacts(account) {
  const u = account.user;
  const p = account.password;
  /** @type {[string, string | HTMLElement][]} */
  const rows = [
    [t("admin.login"), h("code", {}, u.login)],
    [t("admin.name"), u.name],
    [t("admin.email"), u.email ?? "—"],
    [t("account.status"), t(u.active ? "account.active" : "admin.inactive")],
    [t("admin.administrator"), t(u.isAdmin ? "account.yes" : "account.no")],
    [t("account.created"), when(account.createdAt)],
    [t("account.lastSignIn"), when(account.lastSignInAt)],
    [t("account.password"), t(passwordStateKey(p))],
    [t("account.passwordChanged"), p.set ? (p.changedAt ? formatDateTime(p.changedAt) : t("account.unknown")) : "—"],
  ];
  const expiry = temporaryExpiry(p);
  if (expiry) rows.push([t("account.temporaryPassword"), t(expiry.key, { at: formatDateTime(expiry.at) })]);
  return h("dl", { class: "ct-facts" }, rows.flatMap(([term, value]) => [h("dt", {}, term), h("dd", {}, value)]));
}

/**
 * A list with an action per row; a failed action says why under the list.
 * @template T
 * @param {T[]} items
 * @param {string} empty the text when there are none
 * @param {(item: T) => (string | HTMLElement | null)[]} cells
 * @param {(item: T) => { label: string, run: () => Promise<unknown> } | null} action
 */
function actionList(items, empty, cells, action) {
  const failure = h("p", { class: "ct-form__error", role: "alert" });
  if (items.length === 0) return h("p", { class: "ct-muted" }, empty);
  return h(
    "div",
    {},
    h(
      "ul",
      { class: "ct-list" },
      items.map((item) => {
        const a = action(item);
        return h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h("div", { class: "ct-admin__main" }, cells(item)),
          a
            ? h(
                "div",
                { class: "ct-admin__actions" },
                h(
                  "button",
                  {
                    type: "button",
                    class: "ct-button",
                    onclick: (/** @type {Event} */ e) => {
                      const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
                      b.disabled = true;
                      failure.textContent = "";
                      a.run().catch((err) => {
                        b.disabled = false;
                        failure.textContent = errorText(err);
                      });
                    },
                  },
                  a.label,
                ),
              )
            : null,
        );
      }),
    ),
    failure,
  );
}

/**
 * The account's sessions, newest first; `revoke` ends one (null hides the action, for example on the current one).
 * @param {Session[]} sessions
 * @param {(s: Session) => (() => Promise<unknown>) | null} revoke
 */
export function sessionList(sessions, revoke) {
  return actionList(
    sessions,
    t("account.noSessions"),
    (s) => [
      h("span", { class: "ct-admin__name" }, deviceName(s.userAgent) ?? t("account.unknownDevice")),
      s.current ? h("span", { class: "ct-badge ct-badge--on" }, t("account.thisSession")) : null,
      s.local ? h("span", { class: "ct-badge", title: t("account.localHint") }, t("account.local")) : null,
      s.method === "sso" ? h("span", { class: "ct-badge" }, t("account.viaSso")) : null,
      s.method === "password_totp" || s.method === "password_recovery" ? h("span", { class: "ct-badge" }, t("account.viaTwoFactor")) : null,
      h("span", { class: "ct-muted ct-admin__choices" }, t("account.sessionTimes", { seen: formatDateTime(s.lastSeenAt), started: formatDateTime(s.createdAt) })),
    ],
    (s) => {
      const run = revoke(s);
      return run ? { label: t("account.signOutSession"), run } : null;
    },
  );
}

/**
 * Provider identities linked to the account (ADR-0114); `unlink` removes one (null hides the action).
 * @param {import("../lib/account.js").Identity[]} identities
 * @param {((i: import("../lib/account.js").Identity) => Promise<unknown>) | null} unlink
 */
export function identityList(identities, unlink) {
  return actionList(
    identities,
    t("account.noIdentities"),
    (i) => [
      h("span", { class: "ct-admin__name" }, i.providerName),
      h("code", { class: "ct-muted" }, i.subject),
      i.email ? h("span", { class: "ct-muted" }, i.email) : null,
      h("span", { class: "ct-muted ct-admin__choices" }, t("account.identityTimes", { linked: formatDateTime(i.createdAt), used: when(i.lastUsedAt) })),
    ],
    (i) => (unlink ? { label: t("account.unlink"), run: () => unlink(i) } : null),
  );
}

/**
 * The account's API keys; `revoke` revokes an active one.
 * @param {ApiKey[]} keys
 * @param {(k: ApiKey) => Promise<unknown>} revoke
 */
export function keyList(keys, revoke) {
  const expired = (/** @type {ApiKey} */ k) => k.expiresAt !== null && Date.parse(k.expiresAt) <= Date.now();
  return actionList(
    keys,
    t("account.noKeys"),
    (k) => [
      h("span", { class: k.revoked || expired(k) ? "ct-admin__name ct-muted" : "ct-admin__name" }, k.name),
      k.revoked ? h("span", { class: "ct-badge" }, t("account.revoked")) : expired(k) ? h("span", { class: "ct-badge" }, t("account.expired")) : null,
      h(
        "span",
        { class: "ct-muted ct-admin__choices" },
        t("account.keyTimes", { created: formatDateTime(k.createdAt), used: when(k.lastUsedAt) }),
        k.expiresAt && !k.revoked ? ` · ${t("account.keyExpires", { at: formatDateTime(k.expiresAt) })}` : "",
      ),
    ],
    (k) => (k.revoked || expired(k) ? null : { label: t("account.revoke"), run: () => revoke(k) }),
  );
}

/**
 * New password and its confirmation, with the rule shown; `read` checks them as the server will.
 * @param {string | null} login the account's login: the password must differ from it (null: not known yet, an invite)
 * @param {string} idPrefix unique ids for the labels
 * @returns {{ elements: HTMLElement[], read: () => string, focus: () => void }}
 */
export function newPasswordInputs(login, idPrefix) {
  const input = (/** @type {string} */ id) => h("input", { class: "ct-input", id, type: "password", autocomplete: "new-password", maxlength: 1000, required: true });
  const password = input(`${idPrefix}-new`);
  const confirm = input(`${idPrefix}-confirm`);
  const ruleId = `${idPrefix}-rule`;
  password.setAttribute("aria-describedby", ruleId);
  return {
    elements: [
      h(
        "div",
        { class: "ct-form__field" },
        h("label", { class: "ct-label", for: password.id }, t("account.newPassword")),
        password,
        h("p", { class: "ct-form__hint ct-muted", id: ruleId }, passwordRule()),
      ),
      h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: confirm.id }, t("account.confirmPassword")), confirm),
    ],
    read: () => {
      const key = newPasswordError(passwordProblem(password.value, login), password.value, confirm.value);
      if (key) {
        (key === "account.confirmMismatch" ? confirm : password).setAttribute("aria-invalid", "true");
        throw new FormError(t(key, { min: MIN_PASSWORD_LENGTH }));
      }
      password.removeAttribute("aria-invalid");
      confirm.removeAttribute("aria-invalid");
      return password.value;
    },
    focus: () => password.focus(),
  };
}

/**
 * Shows a secret exactly once, with a copy button; it is gone when the dialog closes.
 * @param {string} title
 * @param {string} secret
 * @param {string} note what to do with it
 * @returns {Promise<void>}
 */
export function showSecretOnce(title, secret, note) {
  const status = h("p", { class: "ct-muted", role: "status" });
  const value = h("input", { class: "ct-input ct-secret__value", readonly: true, value: secret, "aria-label": title, spellcheck: "false" });
  const copy = h(
    "button",
    {
      type: "button",
      class: "ct-button",
      onclick: () => {
        const done = () => (status.textContent = t("account.copied"));
        if (navigator.clipboard) navigator.clipboard.writeText(secret).then(done, () => (value.select(), (status.textContent = t("account.copyByHand"))));
        else {
          value.select();
          status.textContent = t("account.copyByHand");
        }
      },
    },
    t("account.copy"),
  );
  // Closed only with Done: Escape or a back gesture would lose a secret that is never shown again.
  const dialog = h("dialog", { class: "ct-dialog", "aria-label": title, closedby: "none" });
  dialog.addEventListener("cancel", (e) => e.preventDefault());
  render(
    dialog,
    h(
      "form",
      { method: "dialog", class: "ct-dialog__form" },
      h("h2", { class: "ct-dialog__title" }, title),
      h("div", { class: "ct-dialog__body ct-form" }, h("p", {}, note), h("div", { class: "ct-secret" }, value, copy), status, h("p", { class: "ct-form__hint ct-muted" }, t("account.shownOnce"))),
      h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("account.done"))),
    ),
  );
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      value.value = "";
      dialog.remove();
      resolve();
    });
    document.body.append(dialog);
    dialog.showModal();
    value.select();
  });
}
