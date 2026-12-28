// Admin panel, sign-in section (ADR-0114): identity providers (OpenID Connect) and the sign-in policy (SSO required
// with break-glass logins, the second-factor policy, session lifetime). A provider's client secret is write-only: the
// form shows whether one is stored and replaces it only when a new one is typed.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText, FormError, openForm } from "../lib/form.js";
import { showMessage } from "../ui/toast.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {{ id: number, key: string, name: string, issuer: string, clientId: string, hasSecret: boolean, scopes: string,
 *   claims: { email: string, name: string, login: string }, enabled: boolean, jit: boolean, newUserGroups: string[],
 *   newUserAdmin: boolean, allowedDomains: string[], trustEmail: boolean, linkedAccounts: number }} Provider
 * @typedef {{ ssoRequired: boolean, breakGlass: string[], twoFactor: "optional" | "admins" | "everyone", sessionDays: number }} Policy
 */

const list = (/** @type {unknown} */ v) =>
  String(v ?? "")
    .split(/[\s,]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** @param {HTMLElement} el */
export async function renderSignIn(el) {
  /** @type {[{ providers: Provider[], redirectUri: string }, { policy: Policy }, { key: string, name: string }[]]} */
  const [{ providers, redirectUri }, { policy }, groups] = await Promise.all([
    api("GET", "/admin/auth/providers"),
    api("GET", "/admin/auth/policy"),
    api("GET", "/admin/groups").then((/** @type {{ groups: { key: string, name: string }[] }} */ d) => d.groups ?? []).catch(() => []),
  ]);
  const redraw = () => reload(el, () => renderSignIn(el));
  const status = h("p", { class: "ct-muted", role: "status" });

  /** @param {string} key */
  const check = async (key) => {
    status.className = "ct-muted";
    status.setAttribute("role", "status");
    status.textContent = t("signInAdmin.checking");
    try {
      /** @type {{ ok: boolean, message?: string, pkce?: boolean }} */
      const r = await api("POST", `/admin/auth/providers/${encodeURIComponent(key)}/check`);
      status.className = r.ok ? "ct-muted" : "ct-form__error";
      status.setAttribute("role", r.ok ? "status" : "alert");
      status.textContent = r.ok ? t(r.pkce ? "signInAdmin.checkOk" : "signInAdmin.checkOkNoPkce") : t("signInAdmin.checkFailed", { reason: r.message ?? "" });
    } catch (e) {
      status.className = "ct-form__error";
      status.textContent = errorText(e);
    }
  };

  render(
    el,
    h("p", { class: "ct-muted" }, t("signInAdmin.intro")),
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("signInAdmin.providers")),
      button(t("signInAdmin.addProvider"), () => void editProvider(null, groups).then((ok) => ok && redraw())),
    ),
    h("p", { class: "ct-muted" }, t("signInAdmin.redirectIntro")),
    h("p", {}, h("code", { class: "ct-two-factor__secret" }, redirectUri)),
    providers.length === 0
      ? h("p", { class: "ct-muted" }, t("signInAdmin.noProviders"))
      : h(
          "ul",
          { class: "ct-list" },
          providers.map((p) =>
            h(
              "li",
              { class: "ct-list__item ct-admin__item" },
              h(
                "div",
                { class: "ct-admin__main" },
                h("span", { class: "ct-admin__name" }, p.name),
                h("code", { class: "ct-muted" }, p.key),
                p.enabled ? null : h("span", { class: "ct-badge" }, t("signInAdmin.disabled")),
                p.jit ? h("span", { class: "ct-badge ct-badge--on" }, t("signInAdmin.jitBadge")) : null,
                p.hasSecret ? null : h("span", { class: "ct-badge" }, t("signInAdmin.publicClient")),
                h("span", { class: "ct-muted ct-admin__choices" }, `${p.issuer} · ${t("signInAdmin.linked", { count: p.linkedAccounts })}`),
              ),
              h(
                "div",
                { class: "ct-admin__actions" },
                button(t("signInAdmin.check"), () => void check(p.key)),
                button(t("admin.edit"), () => void editProvider(p, groups).then((ok) => ok && redraw())),
                button(t("signInAdmin.remove"), () =>
                  void confirmAction(t("signInAdmin.remove"), t("signInAdmin.removeText", { name: p.name, count: p.linkedAccounts }), t("signInAdmin.remove"), () =>
                    api("DELETE", `/admin/auth/providers/${encodeURIComponent(p.key)}`),
                  ).then((ok) => ok && redraw()),
                ),
              ),
            ),
          ),
        ),
    status,
    h("h2", { class: "ct-section-title" }, t("signInAdmin.policy")),
    policyForm(policy, providers.some((p) => p.enabled), redraw),
  );
}

/**
 * The provider form: a new one, or changes to one (the key stays; the secret is replaced only when typed).
 * @param {Provider | null} p
 * @param {{ key: string, name: string }[]} groups
 */
function editProvider(p, groups) {
  return openForm({
    title: p ? t("signInAdmin.editProvider", { name: p.name }) : t("signInAdmin.addProvider"),
    columns: true,
    keepEdits: {},
    fields: [
      { key: "name", label: t("signInAdmin.name"), type: "text", required: true, value: p?.name ?? "", hint: t("signInAdmin.nameHint") },
      { key: "key", label: t("signInAdmin.key"), type: "text", required: true, value: p?.key ?? "", disabled: Boolean(p), code: true, hint: t("signInAdmin.keyHint") },
      { key: "issuer", label: t("signInAdmin.issuer"), type: "text", required: true, value: p?.issuer ?? "", code: true, wide: true, placeholder: "https://login.microsoftonline.com/<tenant>/v2.0", hint: t("signInAdmin.issuerHint") },
      { key: "clientId", label: t("signInAdmin.clientId"), type: "text", required: true, value: p?.clientId ?? "", code: true },
      {
        key: "clientSecret",
        label: t("signInAdmin.clientSecret"),
        type: "password",
        value: "",
        hint: p ? t(p.hasSecret ? "signInAdmin.secretStored" : "signInAdmin.secretNone") : t("signInAdmin.secretHint"),
      },
      ...(p?.hasSecret ? [/** @type {const} */ ({ key: "clearSecret", label: t("signInAdmin.clearSecret"), type: "checkbox", value: false })] : []),
      { key: "scopes", label: t("signInAdmin.scopes"), type: "text", value: p?.scopes ?? "openid email profile", code: true },
      { key: "claimEmail", label: t("signInAdmin.claimEmail"), type: "text", value: p?.claims.email ?? "email", code: true },
      { key: "claimName", label: t("signInAdmin.claimName"), type: "text", value: p?.claims.name ?? "name", code: true },
      { key: "claimLogin", label: t("signInAdmin.claimLogin"), type: "text", value: p?.claims.login ?? "preferred_username", code: true },
      { key: "trustEmail", label: t("signInAdmin.trustEmail"), type: "checkbox", value: p?.trustEmail ?? false, hint: t("signInAdmin.trustEmailHint") },
      { key: "enabled", label: t("signInAdmin.enabled"), type: "checkbox", value: p?.enabled ?? true },
      { key: "jit", label: t("signInAdmin.jit"), type: "checkbox", value: p?.jit ?? false, hint: t("signInAdmin.jitHint") },
      { key: "allowedDomains", label: t("signInAdmin.domains"), type: "text", value: (p?.allowedDomains ?? []).join(", "), hint: t("signInAdmin.domainsHint") },
      ...(groups.length
        ? [/** @type {const} */ ({ key: "newUserGroups", label: t("signInAdmin.groups"), type: "checks", value: p?.newUserGroups ?? [], options: groups.map((g) => ({ value: g.key, label: g.name })) })]
        : []),
      { key: "newUserAdmin", label: t("signInAdmin.newUserAdmin"), type: "checkbox", value: p?.newUserAdmin ?? false, hint: t("signInAdmin.newUserAdminHint") },
    ],
    submitLabel: p ? t("form.save") : t("signInAdmin.addProvider"),
    submit: async (v) => {
      const body = {
        name: String(v.name).trim(),
        issuer: String(v.issuer).trim(),
        clientId: String(v.clientId).trim(),
        scopes: String(v.scopes).trim() || "openid email profile",
        claims: { email: String(v.claimEmail).trim() || "email", name: String(v.claimName).trim() || "name", login: String(v.claimLogin).trim() || "preferred_username" },
        trustEmail: Boolean(v.trustEmail),
        enabled: Boolean(v.enabled),
        jit: Boolean(v.jit),
        allowedDomains: list(v.allowedDomains),
        ...(v.newUserGroups ? { newUserGroups: v.newUserGroups } : {}),
        newUserAdmin: Boolean(v.newUserAdmin),
        ...(v.clientSecret ? { clientSecret: String(v.clientSecret) } : v.clearSecret ? { clientSecret: null } : {}),
      };
      if (!body.name || !body.issuer || !body.clientId) throw new FormError(t("error.required"));
      if (p) await api("PATCH", `/admin/auth/providers/${encodeURIComponent(p.key)}`, body);
      else await api("POST", "/admin/auth/providers", { key: String(v.key).trim(), ...body });
    },
  });
}

/**
 * The sign-in policy, saved as a whole; the server refuses SSO required without a provider and a break-glass
 * administrator, and says so here.
 * @param {Policy} policy
 * @param {boolean} hasProvider
 * @param {() => void} done
 */
function policyForm(policy, hasProvider, done) {
  const required = h("input", { type: "checkbox", checked: policy.ssoRequired, disabled: !hasProvider && !policy.ssoRequired });
  const breakGlass = h("input", { class: "ct-input", id: "ct-policy-break-glass", value: policy.breakGlass.join(", "), spellcheck: "false", autocapitalize: "none" });
  const twoFactor = h(
    "select",
    { class: "ct-input", id: "ct-policy-2fa" },
    ["optional", "admins", "everyone"].map((v) => h("option", { value: v, selected: policy.twoFactor === v }, t(`signInAdmin.twoFactor.${v}`))),
  );
  const days = h("input", { class: "ct-input", id: "ct-policy-days", type: "number", min: 1, max: 90, value: String(policy.sessionDays) });
  const message = h("p", { class: "ct-form__error", role: "alert" });
  const submit = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("form.save"));
  const form = h(
    "form",
    { class: "ct-form ct-account__form", novalidate: true },
    h("label", { class: "ct-check" }, required, t("signInAdmin.ssoRequired")),
    h("p", { class: "ct-form__hint ct-muted" }, t(hasProvider ? "signInAdmin.ssoRequiredHint" : "signInAdmin.ssoNeedsProvider")),
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: breakGlass.id }, t("signInAdmin.breakGlass")), breakGlass, h("p", { class: "ct-form__hint ct-muted" }, t("signInAdmin.breakGlassHint"))),
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: twoFactor.id }, t("signInAdmin.twoFactorPolicy")), twoFactor, h("p", { class: "ct-form__hint ct-muted" }, t("signInAdmin.twoFactorHint"))),
    h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: days.id }, t("signInAdmin.sessionDays")), days, h("p", { class: "ct-form__hint ct-muted" }, t("signInAdmin.sessionDaysHint"))),
    message,
    h("div", { class: "ct-form__actions" }, submit),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    message.textContent = "";
    const n = Number(days.value);
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      message.textContent = t("signInAdmin.sessionDaysRange");
      days.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = t("signInAdmin.saving");
    try {
      await api("PUT", "/admin/auth/policy", { ssoRequired: required.checked, breakGlass: list(breakGlass.value), twoFactor: twoFactor.value, sessionDays: n });
      showMessage(t("signInAdmin.saved"));
      done();
    } catch (err) {
      message.textContent = errorText(err);
      submit.disabled = false;
      submit.textContent = t("form.save");
    }
  });
  return form;
}
