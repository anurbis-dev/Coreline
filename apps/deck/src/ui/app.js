// Deck's window (ADR-0047, ADR-0049). Talks only to the preload bridge. Strings come from locales/en.json.
// Sections: connected programs (live), my projects with the software each allows, and start with the system.
// The window is destroyed when closed, so every open starts here from the main process's state.

import { createTranslator } from "./i18n.js";
import en from "../locales/en.json" with { type: "json" };

const t = createTranslator(/** @type {Record<string, string>} */ (en));

/** @typedef {{ id: number, display: string | null }} Project */
/** @typedef {{ version: string | null, path: string, allowed: boolean }} Install */
/** @typedef {{ key: string, label: string, args: string[], env: Record<string, string>, installed: Install[], configured: boolean, available: boolean }} Software */
/** @typedef {{ id: string, program: string, version: string | null, project: number | null, task: { type: string, id: number } | null }} Program */
/** @typedef {{ id: number, login: string, name: string }} User */
/** @typedef {{ ok: true, signedIn: boolean, offline: boolean, status: "signedOut" | "online" | "offline", server: string, user: User | null, task: { type: string, id: number, name: string } | null, keyNotice?: boolean, update?: Update }} State */
/** @typedef {{ status: string, version: string | null, minimum: string | null, required: boolean, downloadPage: string | null }} Update */
/** @typedef {State | { ok: false, code: string, message: string }} StateResult */
/** @typedef {{ ok: false, code: string, message: string }} Failure */
/**
 * @typedef {{
 *   state: () => Promise<StateResult>,
 *   signIn: (body: { server: string, login: string, password: string }) => Promise<StateResult>,
 *   signOut: () => Promise<StateResult>,
 *   projects: () => Promise<{ ok: true, projects: Project[] } | Failure>,
 *   software: (projectId: number) => Promise<{ ok: true, software: Software[] } | Failure>,
 *   launch: (body: { app: string, project: number, version?: string }) => Promise<{ ok: true } | Failure>,
 *   settings: () => Promise<{ autostart: boolean, canAutostart: boolean }>,
 *   setAutostart: (on: boolean) => Promise<{ ok: true, autostart: boolean } | Failure>,
 *   followPrograms: () => Promise<void>,
 *   installUpdate: () => Promise<{ ok: boolean }>,
 *   openDownload: () => Promise<{ ok: boolean }>,
 *   onState: (listener: (state: State) => void) => void,
 *   onPrograms: (listener: (update: { running: boolean, list: Program[] }) => void) => void,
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
 * "Restart to update", or a link to the download page where this install cannot update itself (ADR-0053).
 * @param {Update | undefined} u
 */
function updateNotice(u) {
  if (!u) return null;
  const action = (/** @type {string} */ label, /** @type {() => void} */ onclick) => h("button", { type: "button", class: "notice-action", onclick }, [label]);
  if (u.status === "ready" && u.version) {
    return h("p", { class: "notice notice-update" }, [t(u.required ? "update.readyRequired" : "update.ready", { version: u.version }), " ", action(t("update.restart"), () => void api.installUpdate())]);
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
  const serverInput = /** @type {HTMLInputElement} */ (h("input", { id: "server", name: "server", type: "url", required: "true", value: server || "http://127.0.0.1:3000", autocomplete: "url" }));
  const loginInput = /** @type {HTMLInputElement} */ (h("input", { id: "login", name: "login", required: "true", autocomplete: "username" }));
  const passwordInput = /** @type {HTMLInputElement} */ (h("input", { id: "password", name: "password", type: "password", required: "true", autocomplete: "current-password" }));
  const submit = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "submit" }, [t("signIn.submit")]));
  const form = h("form", {
    onsubmit: (event) => {
      event.preventDefault();
      submit.disabled = true;
      submit.textContent = t("signIn.working");
      alert.hidden = true;
      void api.signIn({ server: serverInput.value, login: loginInput.value, password: passwordInput.value }).then((result) => {
        if (result.ok && result.signedIn) {
          show(result);
          return;
        }
        alert.hidden = false;
        alert.textContent = result.ok ? t("error.generic") : errorText(result.code, result.message);
        submit.disabled = false;
        submit.textContent = t("signIn.submit");
      });
    },
  }, [
    h("h2", undefined, [t("signIn.title")]),
    alert,
    h("label", undefined, [t("signIn.server"), serverInput]),
    h("label", undefined, [t("signIn.login"), loginInput]),
    h("label", undefined, [t("signIn.password"), passwordInput]),
    submit,
  ]);
  root.replaceChildren(header(null, alert), h("main", undefined, [notices, h("section", { class: "panel" }, [form]), settingsSection()]));
  loginInput.focus();
}

/** @param {Program} program */
function programItem(program) {
  const name = program.program.charAt(0).toUpperCase() + program.program.slice(1);
  /** @type {string[]} */
  const details = [];
  if (program.project !== null) details.push(t("programs.project", { name: projectNames.get(program.project) ?? `#${program.project}` }));
  if (program.task) details.push(t("programs.task", { type: program.task.type, id: program.task.id }));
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

/** @param {State} state */
function homeView(state) {
  const alert = h("p", { class: "alert", role: "alert" });
  alert.hidden = true;
  const projectList = h("div", { class: "projects" }, [h("p", { class: "muted" }, [t("home.loading")])]);
  renderPrograms();
  root.replaceChildren(
    header(state.user, alert),
    h("main", undefined, [
      alert,
      notices,
      h("section", { "aria-labelledby": "programs-title" }, [h("h2", { id: "programs-title" }, [t("programs.title")]), programList]),
      h("section", { "aria-labelledby": "projects-title" }, [h("h2", { id: "projects-title" }, [t("home.projects")]), projectList]),
      settingsSection(),
    ]),
  );
  void api.followPrograms();
  const load = () => {
    projectList.replaceChildren(h("p", { class: "muted" }, [t("home.loading")]));
    void api.projects().then((result) => {
      projectList.replaceChildren();
      if (!result.ok) {
        if (result.code === "unauthorized") return;
        // Offline is not signed out: programs keep working from this computer's copy.
        projectList.append(h("p", { class: "muted" }, [result.code === "network" ? t("home.offline") : errorText(result.code, result.message)]));
        projectList.append(h("button", { type: "button", onclick: load }, [t("home.retry")]));
        return;
      }
      if (!result.projects.length) {
        projectList.append(h("p", { class: "muted" }, [t("home.noProjects")]));
        return;
      }
      for (const project of result.projects) {
        projectNames.set(project.id, project.display || `#${project.id}`);
        projectList.append(projectItem(project));
      }
      renderPrograms();
    });
  };
  load();
}

/**
 * One project: its name, and when opened, the software it allows with a launch button each.
 * @param {Project} project
 */
function projectItem(project) {
  const list = h("div", { class: "software" });
  const note = h("p", { class: "ok", role: "status" });
  note.hidden = true;
  let loaded = false;
  const load = () => {
    list.replaceChildren(h("p", { class: "muted" }, [t("home.loading")]));
    void api.software(project.id).then((result) => {
      list.replaceChildren();
      if (!result.ok) {
        loaded = false;
        list.append(h("p", { class: "alert" }, [errorText(result.code, result.message)]));
        list.append(h("button", { type: "button", onclick: load }, [t("home.retry")]));
        return;
      }
      const all = result.software ?? [];
      if (!all.length) {
        list.append(h("p", { class: "muted" }, [t("home.noSoftware")]));
        return;
      }
      for (const program of all) list.append(softwareCard(project.id, program, note));
      list.append(h("p", { class: "muted small" }, [t("home.alsoSets")]));
    });
  };
  const details = h("details", { class: "project" }, [h("summary", undefined, [project.display || `#${project.id}`]), note, list]);
  details.addEventListener("toggle", () => {
    if (!(/** @type {HTMLDetailsElement} */ (details).open) || loaded) return;
    loaded = true;
    load();
  });
  return details;
}

/**
 * @param {number} projectId
 * @param {Software} program
 * @param {HTMLElement} note
 */
function softwareCard(projectId, program, note) {
  const allowed = program.installed.filter((item) => item.allowed && item.version);
  /** @type {HTMLSelectElement | null} */
  let versionSelect = null;
  if (!program.configured && allowed.length > 1) {
    versionSelect = /** @type {HTMLSelectElement} */ (h("select", { "aria-label": t("home.version") }));
    versionSelect.append(h("option", { value: "" }, [t("home.newest")]));
    for (const item of allowed) {
      if (!item.version) continue;
      versionSelect.append(h("option", { value: item.version }, [item.version]));
    }
  }
  const launch = /** @type {HTMLButtonElement} */ (h("button", { class: "primary", type: "button" }, [t("home.launch")]));
  launch.disabled = !program.available;
  launch.addEventListener("click", () => {
    launch.disabled = true;
    launch.textContent = t("home.launching");
    note.hidden = true;
    const version = versionSelect?.value || undefined;
    void api.launch(version ? { app: program.key, project: projectId, version } : { app: program.key, project: projectId }).then((result) => {
      launch.disabled = !program.available;
      launch.textContent = t("home.launch");
      note.hidden = false;
      note.className = result.ok ? "ok" : "alert";
      note.textContent = result.ok ? t("home.started", { label: program.label }) : `${t("home.failed", { label: program.label })} ${errorText(result.code, result.message)}`;
    });
  });
  /** @type {Array<Node | string>} */
  const status = [];
  if (program.configured) status.push(h("p", { class: "muted small" }, [t("home.configured")]));
  else if (!program.installed.length) status.push(h("p", { class: "muted small" }, [t("home.notInstalled")]));
  else if (!program.available) status.push(h("p", { class: "muted small" }, [t("home.notAllowed")]));
  const variables = Object.entries(program.env ?? {});
  const variableNodes = variables.length
    ? h("dl", undefined, variables.flatMap(([key, value]) => [h("dt", undefined, [key]), h("dd", undefined, [value])]))
    : h("p", { class: "muted small" }, [t("home.noVariables")]);
  const controls = h("div", { class: "row" }, versionSelect ? [versionSelect, launch] : [launch]);
  return h("article", { class: "card" }, [
    h("div", { class: "card-head" }, [h("h3", undefined, [program.label]), controls]),
    ...status,
    h("details", { class: "variables" }, [h("summary", undefined, [t("home.variables")]), variableNodes]),
  ]);
}

/** @param {State} state */
function show(state) {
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
});

// The window opens before the stored session has loaded.
root.replaceChildren(h("main", undefined, [h("p", { class: "muted" }, [t("home.loading")])]));
void api.state().then((result) => {
  if (result.ok) show(result);
  else signInView("");
  document.body.dataset.ready = "1";
});
