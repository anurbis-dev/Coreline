// Deck's window (ADR-0047, ADR-0049). Talks only to the preload bridge. Strings come from locales/en.json, or ru.json for
// a Russian account or, with no account language, a Russian system (ADR-0120).
// Sections: the project picker, the chosen project's software as a grid (installed and allowed here, plugins, live
// connection state), connected programs (live), and start with the system (ADR-0052).
// The window is destroyed when closed, so every open starts here from the main process's state.

import { createTranslator, languageFor, messagesFor, preferredLanguages } from "./i18n.js";
import en from "../locales/en.json" with { type: "json" };
import ru from "../locales/ru.json" with { type: "json" };

const catalogs = { en, ru };
// Electron sets navigator.languages from the system, like the main process's catalog (ADR-0115). The account language
// replaces it as soon as the state says one (ADR-0120).
let language = languageFor(navigator.languages, catalogs);
let t = createTranslator(messagesFor(navigator.languages, catalogs));
document.documentElement.lang = language;

/**
 * Switches the window's strings to the account language (null: the system's). True when the language changed.
 * @param {string | null | undefined} account
 */
function followAccountLanguage(account) {
  const preferred = preferredLanguages(account, navigator.languages);
  const next = languageFor(preferred, catalogs);
  if (next === language) return false;
  language = next;
  t = createTranslator(messagesFor(preferred, catalogs));
  document.documentElement.lang = language;
  return true;
}

/** @typedef {{ id: number, display: string | null }} Project */
/** @typedef {{ version: string | null, path: string, allowed: boolean }} Install */
/** @typedef {{ key: string, loading: "auto" | "manual" | "unavailable" }} Plugin */
/** @typedef {{ status: "installing" | "installed" | "failed" | "manual" | "unsupported", version: string | null, message: string | null }} Panel */
/** @typedef {{ status: "installed" | "failed" | "manual" | "unsupported" | "timeout", version: string | null, message: string | null }} LaunchPanel */
/** @typedef {{ key: string, label: string, versions: string[], args: string[], env: Record<string, string>, installed: Install[], configured: boolean, available: boolean, plugins?: Plugin[], panel?: Panel }} Software */
/** @typedef {{ id: string, program: string, version: string | null, project: number | null, task: { type: string, id: number, label?: string } | null }} Program task.label: the type's name in the account language (ADR-0120) */
/** @typedef {{ id: number, login: string, name: string, language?: string | null }} User */
/** @typedef {{ ok: true, signedIn: boolean, offline: boolean, status: "signedOut" | "connecting" | "online" | "offline", server: string, user: User | null, task: { type: string, id: number, name: string } | null, language?: string | null, keyNotice?: boolean, update?: Update }} State */
/** @typedef {{ status: string, mode?: string, version: string | null, percent?: number | null, minimum: string | null, required: boolean, downloadPage: string | null, error?: string | null, gate?: "open" | "checking" | "updating" | "blocked" }} Update */
/** @typedef {State | { ok: false, code: string, message: string }} StateResult */
/** @typedef {{ ok: false, code: string, message: string }} Failure */
/**
 * @typedef {{
 *   state: () => Promise<StateResult>,
 *   signIn: (body: { server: string, login?: string, password?: string, code?: string, local?: boolean, provider?: string }) => Promise<StateResult>,
 *   localLogin: (server: string) => Promise<string | null>,
 *   providers: (server: string) => Promise<Array<{ key: string, name: string }>>,
 *   cancelSignIn: () => Promise<{ ok: boolean }>,
 *   signOut: () => Promise<StateResult>,
 *   projects: () => Promise<{ ok: true, projects: Project[], last: number | null } | Failure>,
 *   chooseProject: (projectId: number) => Promise<{ ok: boolean }>,
 *   software: (projectId: number, rescan?: boolean) => Promise<{ ok: true, software: Software[] } | Failure>,
 *   launch: (body: { app: string, project: number, version?: string }) => Promise<{ ok: true, plugins?: Plugin[], panel?: LaunchPanel } | Failure>,
 *   settings: () => Promise<{ autostart: boolean, canAutostart: boolean }>,
 *   setAutostart: (on: boolean) => Promise<{ ok: true, autostart: boolean } | Failure>,
 *   followPrograms: () => Promise<void>,
 *   installUpdate: () => Promise<{ ok: boolean }>,
 *   openDownload: () => Promise<{ ok: boolean }>,
 *   openAccount: (server: string) => Promise<{ ok: boolean }>,
 *   retryUpdate: () => Promise<{ ok: boolean }>,
 *   installPanel: (key: string) => Promise<{ ok: boolean, state?: Panel }>,
 *   onPanels: (listener: (state: Record<string, Panel>) => void) => void,
 *   onState: (listener: (state: State) => void) => void,
 *   onPrograms: (listener: (update: { running: boolean, list: Program[] }) => void) => void,
 *   onSoftwareChanged: (listener: (change: { project: number | null }) => void) => void,
 * }} DeckApi
 */

const api = /** @type {DeckApi} */ (/** @type {any} */ (window).coreline);
const root = /** @type {HTMLElement} */ (document.querySelector("#app"));

/**
 * @param {string} tag
 * @param {Record<string, string | ((event: Event) => void) | undefined> | undefined} attrs
 * @param {Array<Node | string>} [children]
 */
function h(tag, attrs, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined) continue;
    if (key === "class") el.className = String(value);
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, String(value));
  }
  for (const child of children) el.append(child instanceof Node ? child : document.createTextNode(child));
  return el;
}

/**
 * @param {string} code
 * @param {string} [detail]
 */
function errorText(code, detail) {
  if (code === "unauthorized") return t("error.wrongCredentials");
  if (code === "too_many_attempts") return t("error.tooManyAttempts");
  if (code === "password_change_required") return t("error.passwordChangeRequired");
  if (code === "two_factor_required") return t("error.twoFactorRequired");
  if (code === "wrong_code") return t("error.wrongCode");
  if (code === "invalid_challenge") return t("error.invalidChallenge");
  if (code === "sso_required") return t("error.ssoRequired");
  // A provider sign-in in the browser (ADR-0117) that ended without one.
  if (code === "sign_in_timeout") return t("error.signInTimeout");
  if (code === "no_account" || code === "account_inactive" || code === "domain_not_allowed") return t("error.providerNoAccount");
  if (["provider_denied", "provider_disabled", "provider_unreachable", "invalid_state", "invalid_grant", "expired_token", "failed"].includes(code)) return t("error.providerFailed");
  if (code === "two_factor_setup_required") return t("error.twoFactorSetupRequired");
  if (code === "temporary_password_expired") return t("error.temporaryPasswordExpired");
  if (code === "network") return t("error.network");
  if (code === "agent_busy") return t("error.agentBusy");
  if (code === "agent_down") return t("error.agentDown");
  if (code === "agent_offline") return t("error.agentOffline");
  if (code === "server") return detail ? `${t("error.server")} ${detail}` : t("error.server");
  if (code === "agent_refused") return detail ? `${t("error.agentRefused")} ${detail}` : t("error.agentRefused");
  if (code === "agent") return detail ? `${t("error.agent")} ${detail}` : t("error.agent");
  return detail ? `${t("error.generic")} ${detail}` : t("error.generic");
}

/** @type {State | null} */
let current = null;
/** Project names by id, for the connected programs list. */
/** @type {Map<number, string>} */
const projectNames = new Map();
/** @type {{ running: boolean, list: Program[] } | null} */
let programs = null;

const statusPill = h("span", { class: "pill", role: "status" });
const notices = h("div", { class: "notices" });
const programList = h("ul", { class: "programs", "aria-live": "polite" });

/** @param {State} state */
function renderChrome(state) {
  statusPill.textContent = t(`status.${state.status}`);
  statusPill.dataset.status = state.status;
  /** @type {Node[]} */
  const items = [];
  if (state.keyNotice) items.push(h("p", { class: "notice" }, [t("notice.keyStore")]));
  if (state.signedIn && state.status === "offline") items.push(h("p", { class: "notice" }, [t("notice.offline")]));
  const update = updateNotice(state.update);
  if (update) items.push(update);
  notices.replaceChildren(...items);
}

/**
 * A downloaded update that waits for a moment that interrupts nobody (with "Restart now" as a shortcut), a failure that
 * is retried, or a link to the download page where this install cannot update itself (ADR-0053, ADR-0056).
 * @param {Update | undefined} u
 */
function updateNotice(u) {
  if (!u) return null;
  const action = (/** @type {string} */ label, /** @type {() => void} */ onclick) => h("button", { type: "button", class: "notice-action", onclick }, [label]);
  if (u.status === "ready" && u.version) {
    if (u.required) return h("p", { class: "notice notice-update" }, [t("update.readyRequired", { version: u.version })]);
    return h("p", { class: "notice notice-update" }, [t("update.ready", { version: u.version }), " ", action(t("update.restart"), () => void api.installUpdate())]);
  }
  if (u.status === "error" && u.mode === "auto" && u.error) {
    return h("p", { class: "notice" }, [t("update.retrying", { message: u.error }), " ", action(t("update.retry"), () => void api.retryUpdate())]);
  }
  if (!u.downloadPage) return null;
  if (u.status === "available" && u.version) return h("p", { class: "notice notice-update" }, [t("update.available", { version: u.version }), " ", action(t("update.download"), () => void api.openDownload())]);
  if (u.required) return h("p", { class: "notice notice-update" }, [t("update.required", { minimum: u.minimum ?? "" }), " ", action(t("update.download"), () => void api.openDownload())]);
  return null;
}

/**
 * @param {User | null} user
 * @param {HTMLElement} alert
 */
function header(user, alert) {
  /** @type {Array<Node | string>} */
  const right = [statusPill];
  if (user) {
    right.push(h("span", { class: "who" }, [user.name]));
    right.push(
      h("button", {
        type: "button",
        onclick: () => {
          void api.signOut().then((result) => {
            if (result.ok) return;
            alert.hidden = false;
            alert.textContent = errorText(result.code, result.message);
          });
        },
      }, [t("home.signOut")]),
    );
  }
  return h("header", { class: "top" }, [h("h1", undefined, [t("app.title")]), h("span", { class: "spacer" }), ...right]);
}

/** The start-with-the-system switch, shown signed in or not. */
function settingsSection() {
  const box = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: "autostart" }));
  box.disabled = true;
  const hint = h("p", { class: "muted small" });
  hint.hidden = true;
  void api.settings().then((s) => {
    box.checked = s.autostart;
    box.disabled = !s.canAutostart;
    if (!s.canAutostart) {
      hint.hidden = false;
      hint.textContent = t("settings.devOnly");
    }
  });
  box.addEventListener("change", () => {
    box.disabled = true;
    void api.setAutostart(box.checked).then((result) => {
      box.disabled = false;
      if (result.ok) box.checked = result.autostart;
      else {
        box.checked = !box.checked;
        hint.hidden = false;
        hint.textContent = errorText(result.code, result.message);
      }
    });
  });
  return h("section", { "aria-labelledby": "settings-title" }, [
    h("h2", { id: "settings-title" }, [t("settings.title")]),
    h("label", { class: "switch", for: "autostart" }, [box, h("span", undefined, [t("settings.autostart")])]),
    hint,
  ]);
}

/** @param {string} server */
function signInView(server) {
  const alert = h("p", { class: "alert", role: "alert" });
  alert.hidden = true;
  // The account must set a new password or turn on two-step verification first (ADR-0054, ADR-0114): that happens on
  // the server's My account page.
  const changePassword = /** @type {HTMLButtonElement} */ (h("button", { type: "button", onclick: () => void api.openAccount(serverInput.value) }, [t("signIn.changePassword")]));
  changePassword.hidden = true;
  /** @param {StateResult} result */
  const refused = (result) => {
    alert.hidden = false;
    alert.textContent = result.ok ? t("error.generic") : errorText(result.code, result.message);
    const inBrowser = !result.ok && (result.code === "password_change_required" || result.code === "two_factor_setup_required");
    changePassword.hidden = !inBrowser;
    if (inBrowser) changePassword.textContent = result.code === "password_change_required" ? t("signIn.changePassword") : t("signIn.openBrowser");
    // A second factor (ADR-0114): the code field appears and keeps the login and password for the next try.
    if (!result.ok && (result.code === "two_factor_required" || result.code === "wrong_code" || result.code === "invalid_challenge")) {
      codeLabel.hidden = false;
      codeInput.required = true;
      codeInput.value = "";
      codeInput.focus();
    }
  };
  const serverInput = /** @type {HTMLInputElement} */ (h("input", { id: "server", name: "server", type: "url", required: "true", value: server || "http://127.0.0.1:3000", autocomplete: "url" }));
  const loginInput = /** @type {HTMLInputElement} */ (h("input", { id: "login", name: "login", required: "true", autocomplete: "username" }));
  const passwordInput = /** @type {HTMLInputElement} */ (h("input", { id: "password", name: "password", type: "password", required: "true", autocomplete: "current-password" }));
  const codeInput = /** @type {HTMLInputElement} */ (h("input", { id: "code", name: "code", autocomplete: "one-time-code", inputmode: "text", maxlength: "64", spellcheck: "false" }));
  const codeLabel = h("label", undefined, [t("signIn.code"), codeInput]);
  codeLabel.hidden = true;
  const submit = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "submit" }, [t("signIn.submit")]));
  // Local sign-in (ADR-0029): when the server offers it to this machine, one button signs in as that login, no password.
  const localButton = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "button" }));
  const localBox = h("div", { class: "local-sign-in" }, [localButton, h("p", { class: "muted small" }, [t("signIn.orPassword")])]);
  localBox.hidden = true;
  // Identity providers (ADR-0117): one button each; the sign-in happens in the system browser while Deck waits.
  const providerButtons = h("div", { class: "provider-buttons" });
  const providerBox = h("div", { class: "local-sign-in" }, [providerButtons, h("p", { class: "muted small" }, [t("signIn.orPasswordBelow")])]);
  providerBox.hidden = true;
  const cancelWait = /** @type {HTMLButtonElement} */ (h("button", { type: "button", onclick: () => void api.cancelSignIn() }, [t("signIn.cancel")]));
  const waitBox = h("div", { class: "local-sign-in", role: "status" }, [h("p", undefined, [t("signIn.waitingForBrowser")]), cancelWait]);
  waitBox.hidden = true;
  /** @type {string | null} */
  let localLogin = null;
  let asked = 0;
  let providerAsked = 0;
  const checkLocal = () => {
    const generation = ++asked;
    void api.localLogin(serverInput.value).then((login) => {
      if (generation !== asked) return;
      localLogin = login;
      localBox.hidden = !login;
      localButton.textContent = login ? t("signIn.continueAs", { login }) : "";
      // With local sign-in on offer the password form is the second choice.
      submit.className = login || !providerBox.hidden ? "" : "primary";
    });
  };
  /** @param {{ key: string, name: string }} provider */
  const providerButton = (provider) => {
    const button = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "button" }, [t("signIn.withProvider", { name: provider.name })]));
    button.addEventListener("click", () => {
      alert.hidden = true;
      changePassword.hidden = true;
      waitBox.hidden = false;
      providerBox.hidden = true;
      form.inert = true;
      cancelWait.focus();
      void api.signIn({ server: serverInput.value, provider: provider.key }).then((result) => {
        if (result.ok && result.signedIn) {
          show(result);
          return;
        }
        waitBox.hidden = true;
        providerBox.hidden = false;
        form.inert = false;
        // Cancelling is the person's own choice: nothing to report.
        if (!(!result.ok && result.code === "sign_in_cancelled")) refused(result);
        button.focus();
      });
    });
    return button;
  };
  const checkProviders = () => {
    const generation = ++providerAsked;
    void api.providers(serverInput.value).then((providers) => {
      if (generation !== providerAsked) return;
      providerButtons.replaceChildren(...providers.map(providerButton));
      providerBox.hidden = providers.length === 0;
      submit.className = localLogin || providers.length ? "" : "primary";
    });
  };
  serverInput.addEventListener("change", checkLocal);
  serverInput.addEventListener("change", checkProviders);
  localButton.addEventListener("click", () => {
    if (!localLogin) return;
    localButton.disabled = true;
    alert.hidden = true;
    changePassword.hidden = true;
    void api.signIn({ server: serverInput.value, local: true }).then((result) => {
      if (result.ok && result.signedIn) {
        show(result);
        return;
      }
      localButton.disabled = false;
      refused(result);
      checkLocal();
    });
  });
  const form = h("form", {
    onsubmit: (event) => {
      event.preventDefault();
      submit.disabled = true;
      submit.textContent = t("signIn.working");
      alert.hidden = true;
      changePassword.hidden = true;
      void api.signIn({ server: serverInput.value, login: loginInput.value, password: passwordInput.value, code: codeLabel.hidden ? "" : codeInput.value }).then((result) => {
        if (result.ok && result.signedIn) {
          show(result);
          return;
        }
        refused(result);
        submit.disabled = false;
        submit.textContent = t("signIn.submit");
      });
    },
  }, [
    h("h2", undefined, [t("signIn.title")]),
    alert,
    changePassword,
    h("label", undefined, [t("signIn.server"), serverInput]),
    localBox,
    providerBox,
    h("label", undefined, [t("signIn.login"), loginInput]),
    h("label", undefined, [t("signIn.password"), passwordInput]),
    codeLabel,
    submit,
  ]);
  root.replaceChildren(header(null, alert), h("main", undefined, [notices, h("section", { class: "panel" }, [waitBox, form]), settingsSection()]));
  loginInput.focus();
  checkLocal();
  checkProviders();
}

/** @param {Program} program */
function programItem(program) {
  const name = program.program.charAt(0).toUpperCase() + program.program.slice(1);
  /** @type {string[]} */
  const details = [];
  if (program.project !== null) details.push(t("programs.project", { name: projectNames.get(program.project) ?? `#${program.project}` }));
  if (program.task) details.push(t("programs.task", { type: program.task.label ?? program.task.type, id: program.task.id }));
  return h("li", { class: "program" }, [
    h("span", { class: "program-name" }, [program.version ? `${name} ${program.version}` : name]),
    h("span", { class: "muted small" }, [details.length ? details.join(" · ") : t("programs.noProject")]),
  ]);
}

function renderPrograms() {
  if (!programs) {
    programList.replaceChildren(h("li", { class: "muted" }, [t("home.loading")]));
    return;
  }
  if (!programs.running) {
    programList.replaceChildren(h("li", { class: "muted" }, [t("programs.agentDown")]));
    return;
  }
  if (!programs.list.length) {
    programList.replaceChildren(h("li", { class: "muted" }, [t("programs.none")]));
    return;
  }
  programList.replaceChildren(...programs.list.map(programItem));
}

/** The project the window shows, its software as last read, and the nodes that show them. */
const home = {
  /** @type {number | null} */
  project: null,
  /** @type {Software[] | null} */
  software: null,
  /** Bumped on every read, so an older answer never replaces a newer one. */
  generation: 0,
  grid: h("div", { class: "grid", "aria-live": "polite" }),
  /** The badge row of each drawn card, by software key: connection changes redraw only these. */
  /** @type {Map<string, { program: Software, slot: HTMLElement }>} */
  badges: new Map(),
  /** Launch buttons waiting for an answer, by software key: their text follows the panel install (ADR-0056). */
  /** @type {Map<string, { program: Software, button: HTMLButtonElement }>} */
  launching: new Map(),
  note: h("p", { class: "ok", role: "status" }),
};

/**
 * A plain tile for a program: its initials on a neutral square. No vendor logo is copied.
 * @param {string} label
 */
function letterTile(label) {
  const words = label.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  const first = words[0] ?? "?";
  const letters = words.length > 1 ? first.slice(0, 1) + (words[words.length - 1] ?? "").slice(0, 1) : first.slice(0, 2);
  return h("span", { class: "tile", "aria-hidden": "true" }, [letters.toUpperCase()]);
}

/** @param {State} state */
function homeView(state) {
  const alert = h("p", { class: "alert", role: "alert" });
  alert.hidden = true;
  const picker = /** @type {HTMLSelectElement} */ (h("select", { id: "project", "aria-label": t("home.project") }));
  picker.disabled = true;
  const pickerRow = h("div", { class: "row" }, [picker]);
  const projectStatus = h("div", { class: "muted" }, [t("home.loading")]);
  const rescan = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "quiet" }, [t("home.rescan")]));
  rescan.hidden = true;
  rescan.addEventListener("click", () => void loadSoftware(true));
  home.note.hidden = true;
  home.grid.replaceChildren();
  home.software = null;
  renderPrograms();
  root.replaceChildren(
    header(state.user, alert),
    h("main", undefined, [
      alert,
      notices,
      h("section", { "aria-labelledby": "project-title" }, [
        h("h2", { id: "project-title" }, [h("label", { for: "project" }, [t("home.project")])]),
        pickerRow,
        projectStatus,
      ]),
      h("section", { "aria-labelledby": "software-title" }, [
        h("div", { class: "section-head" }, [h("h2", { id: "software-title" }, [t("home.software")]), rescan]),
        home.note,
        home.grid,
      ]),
      h("section", { "aria-labelledby": "programs-title" }, [h("h2", { id: "programs-title" }, [t("programs.title")]), programList]),
      settingsSection(),
    ]),
  );
  void api.followPrograms();
  picker.addEventListener("change", () => {
    const id = Number(picker.value);
    if (!Number.isInteger(id)) return;
    home.project = id;
    void api.chooseProject(id);
    void loadSoftware(false);
  });
  const load = () => {
    projectStatus.replaceChildren(t("home.loading"));
    projectStatus.hidden = false;
    void api.projects().then((result) => {
      projectStatus.replaceChildren();
      if (!result.ok) {
        if (result.code === "unauthorized") return;
        // Offline is not signed out: programs keep working from this computer's copy.
        projectStatus.append(h("p", { class: "muted" }, [result.code === "network" ? t("home.offline") : errorText(result.code, result.message)]));
        projectStatus.append(h("button", { type: "button", onclick: load }, [t("home.retry")]));
        return;
      }
      if (!result.projects.length) {
        projectStatus.append(h("p", { class: "muted" }, [t("home.noProjects")]));
        return;
      }
      projectStatus.hidden = true;
      picker.replaceChildren();
      for (const project of result.projects) {
        const name = project.display || `#${project.id}`;
        projectNames.set(project.id, name);
        picker.append(h("option", { value: String(project.id) }, [name]));
      }
      // The project shown last, else the first one.
      const chosen = result.projects.find((p) => p.id === result.last) ?? /** @type {Project} */ (result.projects[0]);
      home.project = chosen.id;
      picker.value = String(chosen.id);
      picker.disabled = result.projects.length < 2;
      rescan.hidden = false;
      renderPrograms();
      void loadSoftware(false);
    });
  };
  load();
}

/**
 * Reads the chosen project's software from the agent and draws the grid.
 * @param {boolean} rescan look for installed software again first
 */
async function loadSoftware(rescan) {
  const project = home.project;
  if (project === null) return;
  const generation = ++home.generation;
  if (!home.software || rescan) home.grid.replaceChildren(h("p", { class: "muted" }, [rescan ? t("home.rescanning") : t("home.loading")]));
  const result = await api.software(project, rescan);
  if (generation !== home.generation) return;
  if (!result.ok) {
    home.software = null;
    home.grid.replaceChildren(
      h("p", { class: "alert" }, [errorText(result.code, result.message)]),
      h("button", { type: "button", onclick: () => void loadSoftware(false) }, [t("home.retry")]),
    );
    return;
  }
  home.software = result.software ?? [];
  renderGrid();
}

/** Draws the grid from the last read, with connected programs from the live list. */
function renderGrid() {
  const all = home.software;
  if (!all || home.project === null) return;
  if (!all.length) {
    home.grid.replaceChildren(h("p", { class: "muted" }, [t("home.noSoftware")]));
    return;
  }
  // Ready to start first, then the rest; the configuration's order within each.
  const ordered = [...all.filter((s) => s.available), ...all.filter((s) => !s.available)];
  home.badges.clear();
  home.grid.replaceChildren(...ordered.map((s) => softwareCard(/** @type {number} */ (home.project), s)));
}

/** Connected programs changed: only the badge rows are redrawn, so a picked version, focus and open panels stay. */
function renderConnected() {
  if (home.project === null) return;
  for (const { program, slot } of home.badges.values()) slot.replaceChildren(...pluginBadges(program, home.project));
}

/**
 * The plugin badges of one program: each enabled plugin, and whether Coreline is connected in this project now.
 * @param {Software} program
 * @param {number} projectId
 */
function pluginBadges(program, projectId) {
  /** @type {Node[]} */
  const badges = [];
  for (const plugin of program.plugins ?? []) {
    const name = plugin.key === "coreline" ? t("plugin.coreline") : plugin.key;
    if (plugin.key === "coreline" && program.panel && program.panel.status !== "unsupported") {
      badges.push(...panelBadge(program, program.panel, name));
      continue;
    }
    const text = plugin.loading === "auto" ? name : plugin.loading === "manual" ? t("plugin.manual", { name }) : t("plugin.unavailable", { name });
    const title = plugin.loading === "auto" ? t("plugin.autoHint") : plugin.loading === "manual" ? t("plugin.manualHint", { label: program.label }) : t("plugin.unavailableHint");
    badges.push(h("span", { class: `badge badge-${plugin.loading}`, title }, [text]));
  }
  const running = (programs?.list ?? []).filter((p) => p.program === program.key && p.project === projectId).length;
  if (running) badges.push(h("span", { class: "badge badge-connected", role: "status" }, [running > 1 ? t("plugin.connectedMany", { count: running }) : t("plugin.connected")]));
  return badges;
}

/**
 * The Photoshop or Premiere panel that Deck installs (ADR-0056): installed, installing, failed with the reason and Try
 * again, or Install where Creative Cloud must do it after one confirmation.
 * @param {Software} program
 * @param {Panel} panel
 * @param {string} name
 * @returns {Node[]}
 */
function panelBadge(program, panel, name) {
  const retry = (/** @type {string} */ label) =>
    h("button", { type: "button", class: "quiet badge-action", onclick: () => void api.installPanel(program.key) }, [label]);
  switch (panel.status) {
    case "installed":
      return [h("span", { class: "badge badge-auto", title: t("panel.installedHint", { label: program.label, version: panel.version ?? "" }) }, [t("panel.installed", { name })])];
    case "failed":
      return [h("span", { class: "badge badge-failed", title: t("panel.failedHint", { message: panel.message ?? "" }) }, [t("panel.failed", { name })]), retry(t("panel.retry"))];
    case "manual":
      return [h("span", { class: "badge badge-manual", title: t("panel.manualHint") }, [t("panel.manual", { name })]), retry(t("panel.manualAction"))];
    default:
      return [h("span", { class: "badge", title: t("panel.installingHint") }, [t("panel.installing", { name })])];
  }
}

/**
 * The launch button's text while it waits: Deck may be installing the program's Coreline panel first (ADR-0056).
 * @param {Software} program
 */
function launchingText(program) {
  const status = program.panel?.status;
  return status === "installing" || status === "failed" ? t("home.installingPanel") : t("home.launching");
}

/**
 * Why the program started without a ready panel (ADR-0056), or "" when the panel is fine.
 * @param {LaunchPanel | undefined} panel
 */
function launchPanelNote(panel) {
  if (!panel) return "";
  if (panel.status === "timeout") return t("home.panelLate");
  if (panel.status === "failed") return t("home.panelFailed", { message: panel.message ?? "" });
  if (panel.status === "manual") return t("panel.manualHint");
  return "";
}

/**
 * The badge row of a card, remembered so connection changes can redraw it alone.
 * @param {Software} program
 * @param {number} projectId
 */
function badgeSlot(program, projectId) {
  const slot = h("div", { class: "badges" }, pluginBadges(program, projectId));
  home.badges.set(program.key, { program, slot });
  return slot;
}

/**
 * One program of the project: a tile, its name, a version picker when several allowed installs exist, and Launch.
 * Software the project allows but this computer does not have is shown greyed with the reason.
 * @param {number} projectId
 * @param {Software} program
 */
function softwareCard(projectId, program) {
  const allowed = program.installed.filter((item) => item.allowed && item.version);
  /** @type {HTMLSelectElement | null} */
  let versionSelect = null;
  if (!program.configured && allowed.length > 1) {
    versionSelect = /** @type {HTMLSelectElement} */ (h("select", { "aria-label": t("home.version", { label: program.label }) }));
    versionSelect.append(h("option", { value: "" }, [t("home.newest")]));
    for (const item of allowed) versionSelect.append(h("option", { value: /** @type {string} */ (item.version) }, [/** @type {string} */ (item.version)]));
  }
  const launch = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "button", "aria-label": t("home.launchLabel", { label: program.label }) }, [t("home.launch")]));
  launch.disabled = !program.available;
  launch.addEventListener("click", () => {
    launch.disabled = true;
    launch.textContent = launchingText(program);
    home.launching.set(program.key, { program, button: launch });
    home.note.hidden = true;
    const version = versionSelect?.value || undefined;
    void api.launch(version ? { app: program.key, project: projectId, version } : { app: program.key, project: projectId }).then((result) => {
      if (home.launching.get(program.key)?.button === launch) home.launching.delete(program.key);
      launch.disabled = !program.available;
      launch.textContent = t("home.launch");
      home.note.hidden = false;
      home.note.className = result.ok ? "ok" : "alert";
      if (!result.ok) {
        home.note.textContent = `${t("home.failed", { label: program.label })} ${errorText(result.code, result.message)}`;
        return;
      }
      const started = t("home.started", { label: program.label });
      const manual = !program.panel && (result.plugins ?? []).some((p) => p.key === "coreline" && p.loading === "manual");
      const panelNote = launchPanelNote(result.panel);
      if (panelNote) home.note.className = "alert";
      home.note.textContent = panelNote ? `${started} ${panelNote}` : manual ? `${started} ${t("plugin.manualHint", { label: program.label })}` : started;
    });
  });
  /** @type {string} */
  let status = "";
  if (program.configured) status = t("home.configured");
  else if (!program.installed.length) status = t("home.notInstalled");
  else if (!program.available) status = program.versions.length ? t("home.notAllowed", { versions: program.versions.join(", ") }) : t("home.notAllowedAny");
  else if (allowed.length === 1) status = allowed[0]?.version ?? "";
  const variables = Object.entries(program.env ?? {});
  return h("article", { class: program.available ? "card" : "card unavailable" }, [
    h("div", { class: "card-head" }, [
      letterTile(program.label),
      h("div", { class: "card-title" }, [h("h3", undefined, [program.label]), status ? h("p", { class: "muted small" }, [status]) : ""]),
    ]),
    badgeSlot(program, projectId),
    h("div", { class: "row controls" }, versionSelect ? [versionSelect, launch] : [launch]),
    variables.length
      ? h("details", { class: "variables" }, [
          h("summary", undefined, [t("home.variables")]),
          h("dl", undefined, variables.flatMap(([key, value]) => [h("dt", undefined, [key]), h("dd", undefined, [value])])),
        ])
      : "",
  ]);
}

/**
 * The start's update check, an update being installed, or a required update that failed (ADR-0056): the window shows
 * only this until work can start.
 * @param {Update} u
 */
function gateView(u) {
  /** @type {Node[]} */
  const body = [];
  if (u.gate === "checking") body.push(h("h2", undefined, [t("gate.checking")]), h("progress", { "aria-label": t("gate.checking") }));
  else if (u.gate === "updating") {
    body.push(h("h2", undefined, [t("gate.updating")]));
    if (u.version) body.push(h("p", { class: "muted" }, [t("gate.updatingVersion", { version: u.version })]));
    const bar = /** @type {HTMLProgressElement} */ (h("progress", { max: "100", "aria-label": t("gate.updating") }));
    const downloading = u.status !== "ready" && typeof u.percent === "number" && u.percent < 100;
    if (downloading) bar.value = /** @type {number} */ (u.percent);
    const step = u.status === "ready" ? t("gate.installing") : downloading ? t("gate.progress", { percent: /** @type {number} */ (u.percent) }) : t("gate.verifying");
    body.push(bar, h("p", { class: "muted small", role: "status" }, [step]));
  } else {
    body.push(
      h("h2", undefined, [t("gate.blocked")]),
      h("p", { class: "alert", role: "alert" }, [t("gate.blockedText", { minimum: u.minimum ?? "", message: u.error ?? "" })]),
      h("p", { class: "muted small" }, [t("gate.blockedRetry")]),
      h("div", { class: "row" }, [
        h("button", { type: "button", class: "primary", onclick: () => void api.retryUpdate() }, [t("update.retry")]),
        u.downloadPage ? h("button", { type: "button", onclick: () => void api.openDownload() }, [t("gate.download")]) : "",
      ]),
    );
  }
  root.replaceChildren(h("header", { class: "top" }, [h("h1", undefined, [t("app.title")])]), h("main", undefined, [h("section", { class: "gate", "aria-live": "polite" }, body)]));
}

/** @param {State} state */
function show(state) {
  // A new account language redraws the whole view in it (ADR-0120); what the view holds comes back from state.
  if (followAccountLanguage(state.language ?? null)) {
    current = null;
    renderPrograms();
  }
  const gate = state.update?.gate;
  if (gate && gate !== "open") {
    // The next state after the gate opens draws the whole view again.
    current = null;
    gateView(/** @type {Update} */ (state.update));
    return;
  }
  const was = current;
  current = state;
  renderChrome(state);
  // A new view only when who is signed in changes; status and notices update in place.
  if (was && was.signedIn === state.signedIn && was.user?.id === state.user?.id) return;
  if (state.signedIn && state.user) homeView(state);
  else signInView(state.server);
}

api.onState((state) => show(state));
api.onPrograms((update) => {
  programs = update;
  renderPrograms();
  // The connected badges in the grid follow the same list.
  renderConnected();
});
// A panel's install state changed (ADR-0056): only the badge rows are redrawn.
api.onPanels((state) => {
  for (const program of home.software ?? []) {
    const panel = state[program.key];
    if (program.panel && panel) program.panel = panel;
  }
  for (const { program, button } of home.launching.values()) button.textContent = launchingText(program);
  renderConnected();
});
// The project's configuration changed on the server: read its software again, no polling (ADR-0052).
api.onSoftwareChanged((change) => {
  if (change.project === null || change.project === home.project) void loadSoftware(false);
});

// The window opens before the stored session has loaded.
root.replaceChildren(h("main", undefined, [h("p", { class: "muted" }, [t("home.loading")])]));
void api.state().then((result) => {
  if (result.ok) show(result);
  else signInView("");
  document.body.dataset.ready = "1";
});
