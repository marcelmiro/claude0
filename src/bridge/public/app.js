// No build step: the browser loads these modules as they are. No login: request-guard.ts admits
// same-origin requests from the tailnet owner.
import { render } from "preact";
import { html } from "./markup.js";
import { authed, connected, copied, error, loadingAuth, notice, screenOnTop } from "./state.js";
import { refreshRepos } from "./repos.js";
import { NO_RESPONSE, onRequestSettled, startWait } from "./net.js";
import { installCrashReport } from "./crash.js";
import { paintSavedSessions, refreshSessions, restoreLastOpen } from "./data.js";
import { applyDeepLink, followNotificationTap, initPush } from "./push.js";
import { connectStream } from "./stream.js";
import { Lightbox } from "./lightbox.js";
import { DiffView, FilesView } from "./files.js";
import { ActionSheet, ConfigSheet, SessionSheet } from "./sheets.js";
import { AgentList, SubagentView } from "./agents.js";
import { Shell } from "./shell.js";
import { History } from "./history.js";
import { NewSession } from "./new-session.js";
import { List, Spinner, Unavailable } from "./list.js";
import { Detail } from "./detail.js";
import { applyUpdate, updateReady, updating } from "./update.js";
import { traceCatch } from "./trace.js";

/** @type {Record<import("../../types").ClientScreen, () => unknown>} */
const SCREENS = { session: Detail, shell: Shell, "new-session": NewSession, history: History, home: List };

function App() {
  if (loadingAuth.value) return html`<${Spinner} />`;
  if (!authed.value) return html`<${Unavailable} />`;
  const top = screenOnTop();
  const screen = html`<${SCREENS[top]} />`;
  // A failed fetch stays until a refresh succeeds; a dropped stream is transient. Home and a
  // session say it in their ConnPill instead.
  const pillOnScreen = top === "session" || top === "home";
  const banner = pillOnScreen ? null : error.value === NO_RESPONSE ? NO_RESPONSE : !connected.value ? "reconnecting…" : null;
  // A newer shell build is active in the worker (update.js): the reload paints it from the cache.
  const update =
    updateReady.value &&
    html`<button class="update-banner" onClick=${applyUpdate}>${updating.value ? "Updating…" : "Portkey updated · tap to reload"}</button>`;
  return html`${screen}${update}${banner && html`<div class="offline">${banner}</div>`}<${ActionSheet} /><${SessionSheet} /><${ConfigSheet} /><${AgentList} /><${SubagentView} /><${DiffView} /><${FilesView} /><${NoticeToast} /><${CopiedToast} /><${Lightbox} />`;
}

function NoticeToast() {
  if (!notice.value) return null;
  return html`<div class="notice-toast">${notice.value}</div>`;
}

function CopiedToast() {
  if (!copied.value) return null;
  return html`<div class="copied-toast">✓ copied</div>`;
}

// Installed before the first render; the boot catch below reports through it.
const reportCaught = installCrashReport(onRequestSettled);

// The static spinner in index.html owns the screen until the first probe resolves: rendering
// earlier would replace it with a second spinner and restart its animation.
let booted = false;
function boot() {
  if (booted) return;
  booted = true;
  loadingAuth.value = false;
  const root = document.getElementById("app");
  if (root) render(html`<${App} />`, root);
}

// iOS evicts the backgrounded page constantly, so a reopen would start from a blank spinner. Paint
// the saved list now; the probe below replaces it, or a 403 flips to the unavailable screen.
try {
  if (paintSavedSessions()) {
    restoreLastOpen();
    boot();
  }
} catch (e) {
  traceCatch(e);
  // The first render threw on the saved list: the probe below still runs and persists a fresh one.
  reportCaught(e);
}

// `loadedHidden`: iOS loaded the page in the background, so `ms` includes time nobody was looking
// (docs/portkey.md § Load timing).
startWait(
  "boot",
  { snapshot: authed.value, ...(document.visibilityState !== "visible" && { loadedHidden: true }) },
  Math.round(performance.timeOrigin),
);
/** @type {number | undefined} */
let bootTimeout;
void refreshRepos();
void refreshSessions()
  .then(() => {
    clearTimeout(bootTimeout);
    if (authed.value) {
      restoreLastOpen(); // a deep link or tap below wins
      applyDeepLink();
      void followNotificationTap(); // also clears the shade + badge
      connectStream(); // its open fetches the composer button's config (refreshComposerConfig)
      void initPush();
    }
  })
  .finally(boot);

bootTimeout = setTimeout(() => {
  if (!authed.value) error.value = "connection timeout";
  boot();
}, 20000);
