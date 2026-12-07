// Entry point: applies the person's theme, loads translations, then defines the elements; <ct-app> in index.html starts the app.

import { initI18n } from "./i18n/index.js";
import { onSessionChange } from "./lib/session.js";
import { applyColors, loadTheme } from "./lib/theme.js";
import { installPanScroll } from "./ui/pan-scroll.js";
import { CtAccount } from "./components/ct-account.js";
import { CtAdmin } from "./components/ct-admin.js";
import { CtApp } from "./components/ct-app.js";
import { CtDeck } from "./components/ct-deck.js";
import { CtGrid } from "./components/ct-grid.js";
import { CtInbox } from "./components/ct-inbox.js";
import { CtMyTasks } from "./components/ct-my-tasks.js";
import { CtNotFound } from "./components/ct-not-found.js";
import { CtNote } from "./components/ct-note.js";
import { CtNotes } from "./components/ct-notes.js";
import { CtPassword } from "./components/ct-password.js";
import { CtProject } from "./components/ct-project.js";
import { CtRecord } from "./components/ct-record.js";
import { CtRecordView } from "./components/entity/record-view.js";
import { CtReview } from "./components/ct-review.js";
import { CtSignIn } from "./components/ct-sign-in.js";
import { CtThemeStudio } from "./components/ct-theme-studio.js";
import { CtTopbar } from "./components/ct-topbar.js";

// The theme of the last user in this browser at once, then the signed-in user's (each person has their own).
applyColors(loadTheme().colors);
onSessionChange(() => applyColors(loadTheme().colors));
installPanScroll();
await initI18n();
customElements.define("ct-sign-in", CtSignIn);
customElements.define("ct-not-found", CtNotFound);
customElements.define("ct-deck", CtDeck);
customElements.define("ct-project", CtProject);
customElements.define("ct-grid", CtGrid);
customElements.define("ct-record", CtRecord);
customElements.define("ct-record-view", CtRecordView);
customElements.define("ct-inbox", CtInbox);
customElements.define("ct-my-tasks", CtMyTasks);
customElements.define("ct-theme-studio", CtThemeStudio);
customElements.define("ct-admin", CtAdmin);
customElements.define("ct-account", CtAccount);
customElements.define("ct-password", CtPassword);
customElements.define("ct-topbar", CtTopbar);
customElements.define("ct-notes", CtNotes);
customElements.define("ct-note", CtNote);
customElements.define("ct-review", CtReview);
customElements.define("ct-app", CtApp);
