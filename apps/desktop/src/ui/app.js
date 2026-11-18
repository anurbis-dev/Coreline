// Launcher window (ADR-0033). Talks only to the preload bridge. Strings come from locales/en.json.

import { createTranslator } from "./i18n.js";
import en from "../locales/en.json" with { type: "json" };

const t = createTranslator(/** @type {Record<string, string>} */ (en));

/** @typedef {{ id: number, display: string | null }} Project */
/** @typedef {{ version: string | null, path: string, allowed: boolean }} Install */
/** @typedef {{ key: string, label: string, args: string[], env: Record<string, string>, installed: Install[], configured: boolean, available: boolean }} Software */
/** @typedef {{ ok: true, signedIn: boolean, offline: boolean, server: string, user: { id: number, login: string, name: string } | null } | { ok: false, code: string, message: string }} StateResult */
/** @typedef {{ state: () => Promise<StateResult>, signIn: (body: { server: string, login: string, password: string }) => Promise<StateResult>, signOut: () => Promise<StateResult>, projects: () => Promise<{ ok: true, projects: Project[] } | { ok: false, code: string, message: string }>, software: (projectId: number) => Promise<{ ok: true, software: Software[] } | { ok: false, code: string, message: string }>, launch: (body: { app: string, project: number, version?: string }) => Promise<{ ok: true } | { ok: false, code: string, message: string }> }} DesktopApi */

const api = /** @type {DesktopApi} */ (/** @type {any} */ (window).cuetrack);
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
  if (code === "agent_stop") return t("error.agentStop");
  if (code === "agent_owner") return t("error.agentOwner");
  if (code === "agent_offline") return t("error.agentOffline");
  if (code === "server") return detail ? `${t("error.server")} ${detail}` : t("error.server");
  if (code === "agent_refused") return detail ? `${t("error.agentRefused")} ${detail}` : t("error.agentRefused");
  if (code === "agent") return detail ? `${t("error.agent")} ${detail}` : t("error.agent");
  return detail ? `${t("error.generic")} ${detail}` : t("error.generic");
}

/**
 * @param {string} server
 */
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
        if (result.ok && result.signedIn && result.user) {
          projectsView(result.user);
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
  root.replaceChildren(shell(null), h("main", undefined, [h("div", { class: "panel" }, [form])]));
  loginInput.focus();
}

/**
 * @param {{ name: string } | null} user
 * @param {() => void} [onSignOut]
 */
function shell(user, onSignOut) {
  /** @type {Array<Node | string>} */
  const right = [];
  if (user) {
    right.push(h("span", { class: "who" }, [t("home.signedInAs", { name: user.name })]));
    right.push(h("button", { type: "button", onclick: () => onSignOut?.() }, [t("home.signOut")]));
  }
  return h("header", { class: "top" }, [h("h1", undefined, [t("app.title")]), h("span", { class: "spacer" }), ...right]);
}

/**
 * Sign-out is refused while the local agent does not stop; the reason is shown in `alert`.
 * @param {HTMLElement} alert
 */
function signOutInto(alert) {
  return () => {
    void api.signOut().then((result) => {
      if (result.ok) {
        signInView(result.server);
        return;
      }
      alert.hidden = false;
      alert.textContent = errorText(result.code, result.message);
    });
  };
}

/**
 * @param {{ id: number, login: string, name: string }} user
 */
function projectsView(user) {
  const alert = h("p", { class: "alert", role: "alert" });
  alert.hidden = true;
  const list = h("div", { class: "projects" }, [h("p", { class: "muted" }, [t("home.loading")])]);
  root.replaceChildren(shell(user, signOutInto(alert)), h("main", undefined, [h("h2", undefined, [t("home.projects")]), alert, list]));
  const load = () => {
    list.replaceChildren(h("p", { class: "muted" }, [t("home.loading")]));
    void api.projects().then((result) => {
      list.replaceChildren();
      if (!result.ok) {
        if (result.code === "unauthorized") {
          signInView("");
          return;
        }
        // Offline is not signed out: programs keep working from this computer's copy.
        alert.hidden = false;
        alert.textContent = result.code === "network" ? t("home.offline") : errorText(result.code, result.message);
        list.append(h("button", { type: "button", onclick: () => { alert.hidden = true; load(); } }, [t("home.retry")]));
        return;
      }
      alert.hidden = true;
      if (!result.projects.length) {
        list.append(h("p", { class: "muted" }, [t("home.noProjects")]));
        return;
      }
      for (const project of result.projects) {
        const label = project.display || `#${project.id}`;
        list.append(h("button", { class: "project", type: "button", onclick: () => softwareView(user, project) }, [label]));
      }
    });
  };
  load();
}

/**
 * @param {{ id: number, login: string, name: string }} user
 * @param {Project} project
 */
function softwareView(user, project) {
  const alert = h("p", { class: "alert", role: "alert" });
  alert.hidden = true;
  const note = h("p", { class: "ok", role: "status" });
  note.hidden = true;
  const list = h("div", { class: "software" }, [h("p", { class: "muted" }, [t("home.loading")])]);
  const title = project.display || `#${project.id}`;
  const back = h("button", { class: "back", type: "button", onclick: () => projectsView(user) }, [t("home.back")]);
  root.replaceChildren(
    shell(user, signOutInto(alert)),
    h("main", undefined, [back, h("h2", undefined, [`${title} — ${t("home.software")}`]), alert, note, list]),
  );
  const load = () => {
    list.replaceChildren(h("p", { class: "muted" }, [t("home.loading")]));
    void api.software(project.id).then((result) => {
      list.replaceChildren();
      if (!result.ok) {
        alert.hidden = false;
        alert.textContent = errorText(result.code, result.message);
        list.append(h("button", { type: "button", onclick: () => { alert.hidden = true; load(); } }, [t("home.retry")]));
        return;
      }
      alert.hidden = true;
      const programs = result.software ?? [];
      if (!programs.length) {
        list.append(h("p", { class: "muted" }, [t("home.noSoftware")]));
        return;
      }
      for (const program of programs) list.append(softwareCard(project.id, program, note));
      list.append(h("p", { class: "muted" }, [t("home.alsoSets")]));
    });
  };
  load();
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
  if (program.configured) status.push(h("p", { class: "muted" }, [t("home.configured")]));
  else if (!program.installed.length) status.push(h("p", { class: "muted" }, [t("home.notInstalled")]));
  else if (!program.available) status.push(h("p", { class: "muted" }, [t("home.notAllowed")]));
  const variables = Object.entries(program.env ?? {});
  /** @type {Array<Node | string>} */
  const variableNodes = [h("p", undefined, [t("home.variables")])];
  if (!variables.length) variableNodes.push(h("p", { class: "muted" }, [t("home.noVariables")]));
  else {
    variableNodes.push(h("dl", undefined, variables.flatMap(([key, value]) => [h("dt", undefined, [key]), h("dd", undefined, [value])])));
  }
  const controls = h("div", { class: "row" }, versionSelect ? [versionSelect, launch] : [launch]);
  return h("article", { class: "card" }, [h("h2", undefined, [program.label]), ...status, ...variableNodes, controls]);
}

// The window opens before the stored session has loaded.
root.replaceChildren(h("main", undefined, [h("p", { class: "muted" }, [t("home.loading")])]));
void api.state().then((result) => {
  if (result.ok && result.signedIn && result.user) projectsView(result.user);
  else signInView(result.ok ? result.server : "");
});
