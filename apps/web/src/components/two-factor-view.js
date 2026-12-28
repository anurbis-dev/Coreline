// Two-factor enrolment and recovery codes (ADR-0114), shared by "My account" and the page a session sees while the
// studio requires a second factor. The QR code is drawn here from the otpauth URI: the secret never leaves the page
// for a QR service.

import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { encodeQr, qrPath } from "../lib/qr.js";

const SVG = "http://www.w3.org/2000/svg";

/**
 * The otpauth URI as a QR code (SVG), sized by CSS.
 * @param {string} uri
 */
export function qrImage(uri) {
  const { path, size } = qrPath(encodeQr(uri));
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "ct-two-factor__qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", t("twoFactor.qrLabel"));
  svg.setAttribute("shape-rendering", "crispEdges");
  const back = document.createElementNS(SVG, "rect");
  back.setAttribute("width", String(size));
  back.setAttribute("height", String(size));
  back.setAttribute("class", "ct-two-factor__qr-back");
  const dark = document.createElementNS(SVG, "path");
  dark.setAttribute("d", path);
  dark.setAttribute("class", "ct-two-factor__qr-dark");
  svg.append(back, dark);
  return svg;
}

/** A base32 secret in groups of four, easier to type into an app by hand. */
export const groupedSecret = (/** @type {string} */ secret) => secret.replace(/(.{4})(?=.)/g, "$1 ");

/**
 * An input for a six-digit code from the authenticator app.
 * @param {string} id
 */
export function codeInput(id) {
  return h("input", {
    class: "ct-input ct-two-factor__code",
    id,
    name: "one-time-code",
    inputmode: "numeric",
    autocomplete: "one-time-code",
    pattern: "[0-9 ]*",
    maxlength: 7,
    required: true,
    spellcheck: "false",
  });
}

/**
 * Recovery codes, shown once, with copy and download, and a confirmation that they were stored.
 * @param {string[]} codes
 * @param {() => void} done
 */
export function recoveryCodesView(codes, done) {
  const status = h("p", { class: "ct-muted", role: "status" });
  const text = codes.join("\n");
  const saved = h("input", { type: "checkbox" });
  const finish = h("button", { type: "button", class: "ct-button ct-button--primary", disabled: true, onclick: () => done() }, t("account.done"));
  saved.addEventListener("change", () => (finish.disabled = !saved.checked));
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${t("twoFactor.codesFileHeader")}\n\n${text}\n`], { type: "text/plain" }));
    const a = h("a", { href: url, download: "coreline-recovery-codes.txt" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return h(
    "div",
    { class: "ct-two-factor__codes" },
    h("p", {}, t("twoFactor.codesIntro")),
    h("ol", { class: "ct-two-factor__code-list" }, codes.map((c) => h("li", {}, h("code", {}, c)))),
    h(
      "div",
      { class: "ct-form__actions" },
      h(
        "button",
        {
          type: "button",
          class: "ct-button",
          onclick: () => {
            if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => (status.textContent = t("account.copied")), () => (status.textContent = t("account.copyByHand")));
            else status.textContent = t("account.copyByHand");
          },
        },
        t("account.copy"),
      ),
      h("button", { type: "button", class: "ct-button", onclick: download }, t("twoFactor.download")),
    ),
    status,
    h("label", { class: "ct-check" }, saved, t("twoFactor.codesSaved")),
    h("div", { class: "ct-form__actions" }, finish),
  );
}

/**
 * Enrolment: the password (when asked), then the QR code and the secret, then a code from the app, then the recovery
 * codes. Every step says what it waits for; a failure says why and keeps what was typed.
 * @param {{ askPassword: boolean, onEnabled: () => void, onCancel?: () => void }} options
 */
export function enrolment({ askPassword, onEnabled, onCancel }) {
  const box = h("div", { class: "ct-two-factor" });
  const cancel = onCancel ? h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => onCancel() }, t("dialog.cancel")) : null;

  const passwordStep = () => {
    const password = h("input", { class: "ct-input", id: "ct-two-factor-password", type: "password", autocomplete: "current-password", maxlength: 1000, required: true });
    const message = h("p", { class: "ct-form__error", role: "alert" });
    const submit = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("twoFactor.continue"));
    const form = h(
      "form",
      { class: "ct-form", novalidate: true },
      h("p", {}, t("twoFactor.passwordIntro")),
      h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: password.id }, t("account.currentPassword")), password),
      message,
      h("div", { class: "ct-form__actions" }, submit, cancel),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!password.value) {
        message.textContent = t("error.required");
        password.focus();
        return;
      }
      submit.disabled = true;
      submit.textContent = t("twoFactor.preparing");
      void start(password.value).catch((err) => {
        message.textContent = err instanceof ApiError && err.code === "wrong_password" ? t("error.wrongPassword") : errorText(err);
        submit.disabled = false;
        submit.textContent = t("twoFactor.continue");
        password.select();
      });
    });
    render(box, form);
    password.focus();
  };

  /** @param {string | null} password */
  const start = async (password) => {
    /** @type {{ secret: string, uri: string }} */
    const setup = await api("POST", "/auth/2fa/setup", password === null ? {} : { password });
    scanStep(setup);
  };

  /** @param {{ secret: string, uri: string }} setup */
  const scanStep = (setup) => {
    const code = codeInput("ct-two-factor-code");
    const message = h("p", { class: "ct-form__error", role: "alert" });
    const submit = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("twoFactor.turnOn"));
    const form = h(
      "form",
      { class: "ct-form", novalidate: true },
      h("p", {}, t("twoFactor.scanIntro")),
      h("div", { class: "ct-two-factor__scan" }, qrImage(setup.uri)),
      h(
        "details",
        { class: "ct-two-factor__manual" },
        h("summary", {}, t("twoFactor.cannotScan")),
        h("p", { class: "ct-muted" }, t("twoFactor.manualIntro")),
        h("p", {}, h("code", { class: "ct-two-factor__secret" }, groupedSecret(setup.secret))),
      ),
      h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: code.id }, t("twoFactor.codeLabel")), code, h("p", { class: "ct-form__hint ct-muted" }, t("twoFactor.codeHint"))),
      message,
      h("div", { class: "ct-form__actions" }, submit, cancel),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const value = code.value.replace(/\s/g, "");
      if (!/^\d{6}$/.test(value)) {
        message.textContent = t("twoFactor.codeShape");
        code.setAttribute("aria-invalid", "true");
        code.focus();
        return;
      }
      code.removeAttribute("aria-invalid");
      submit.disabled = true;
      submit.textContent = t("twoFactor.checking");
      api("POST", "/auth/2fa/enable", { code: value }).then(
        (/** @type {{ recoveryCodes: string[] }} */ r) => render(box, h("h3", { class: "ct-admin__subtitle" }, t("twoFactor.onTitle")), recoveryCodesView(r.recoveryCodes, onEnabled)),
        (err) => {
          submit.disabled = false;
          submit.textContent = t("twoFactor.turnOn");
          if (err instanceof ApiError && err.code === "setup_expired") {
            render(box, h("p", { class: "ct-form__error", role: "alert" }, t("twoFactor.setupExpired")), h("button", { type: "button", class: "ct-button", onclick: () => (askPassword ? passwordStep() : void start(null).catch(failed)) }, t("twoFactor.startAgain")));
            return;
          }
          message.textContent = err instanceof ApiError && err.code === "wrong_code" ? t("twoFactor.wrongCode") : errorText(err);
          code.select();
        },
      );
    });
    render(box, form);
    code.focus();
  };

  /** @param {unknown} err */
  const failed = (err) => render(box, h("p", { class: "ct-form__error", role: "alert" }, errorText(err)), h("div", { class: "ct-form__actions" }, h("button", { type: "button", class: "ct-button", onclick: () => void start(null).catch(failed) }, t("app.reload")), cancel));

  if (askPassword) passwordStep();
  else {
    render(box, h("p", { class: "ct-muted", role: "status" }, t("twoFactor.preparing")));
    void start(null).catch(failed);
  }
  return box;
}
