// Entry point: loads translations, then defines the elements; <ct-app> in index.html starts the app.

import { initI18n } from "./i18n/index.js";
import { CtAdmin } from "./components/ct-admin.js";
import { CtApp } from "./components/ct-app.js";
import { CtHome, CtNotFound } from "./components/ct-home.js";
import { CtGrid } from "./components/ct-grid.js";
import { CtNav } from "./components/ct-nav.js";
import { CtNote } from "./components/ct-note.js";
import { CtNotes } from "./components/ct-notes.js";
import { CtProject } from "./components/ct-project.js";
import { CtSignIn } from "./components/ct-sign-in.js";

await initI18n();
customElements.define("ct-sign-in", CtSignIn);
customElements.define("ct-home", CtHome);
customElements.define("ct-not-found", CtNotFound);
customElements.define("ct-project", CtProject);
customElements.define("ct-grid", CtGrid);
customElements.define("ct-admin", CtAdmin);
customElements.define("ct-nav", CtNav);
customElements.define("ct-notes", CtNotes);
customElements.define("ct-note", CtNote);
customElements.define("ct-app", CtApp);
