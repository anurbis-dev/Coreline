// Entry point of the client review site (ADR-0098), served for every page under /client (client.html). It loads the
// translations, then defines the site's own elements; no studio page module is loaded.

import { initI18n } from "./i18n/index.js";
import { CtClientApp, CtClientNotFound } from "./components/client/ct-client-app.js";
import { CtClientContainer } from "./components/client/ct-client-container.js";
import { CtClientFeedback } from "./components/client/ct-client-feedback.js";
import { CtClientHome } from "./components/client/ct-client-home.js";
import { CtClientInvite } from "./components/client/ct-client-invite.js";
import { CtClientNotices } from "./components/client/ct-client-notices.js";
import { CtClientPassword } from "./components/client/ct-client-password.js";
import { CtClientReview } from "./components/client/ct-client-review.js";
import { CtClientSignIn } from "./components/client/ct-client-sign-in.js";

await initI18n();
customElements.define("ct-client-sign-in", CtClientSignIn);
customElements.define("ct-client-invite", CtClientInvite);
customElements.define("ct-client-password", CtClientPassword);
customElements.define("ct-client-home", CtClientHome);
customElements.define("ct-client-container", CtClientContainer);
customElements.define("ct-client-review", CtClientReview);
customElements.define("ct-client-feedback", CtClientFeedback);
customElements.define("ct-client-notices", CtClientNotices);
customElements.define("ct-client-not-found", CtClientNotFound);
customElements.define("ct-client-app", CtClientApp);
