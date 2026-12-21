// Claude0 (portkey) mobile bridge UI — Preact + signals + htm, no build step. No login:
// the bridge admits same-origin requests from the tailnet owner (request-guard.ts).
// The entry: the screen switch, the toasts, and boot.
import { render } from "preact";
import { html } from "./markup.js";
import { authed, connected, copied, error, loadingAuth, notice, selectedId, showHistory, showNewSession, showShell } from "./state.js";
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

function App() {
  if (loadingAuth.value) return html`<${Spinner} />`;
  if (!authed.value) return html`<${Unavailable} />`;
  // An open session outranks every other screen, so one opened over them (a notification
  // tap, a relaunch restore) shows at once and back returns to the screen beneath.
  const screen = selectedId.value
    ? html`<${Detail} />`
    : showShell.value
      ? html`<${Shell} />`
      : showNewSession.value
        ? html`<${NewSession} />`
        : showHistory.value
          ? html`<${History} />`
          : html`<${List} />`;
  // Bottom connectivity banner: a failed fetch (NO_RESPONSE) is the persistent
  // state (stays until a refresh succeeds); a dropped SSE socket is the transient one.
  // Home and a session say it in their ConnPill; the screens without one keep the banner.
  const pillOnScreen = !!selectedId.value || (!showShell.value && !showNewSession.value && !showHistory.value);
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

// A brief centered "✓ copied" pill, shown on any successful clipboard write.
function CopiedToast() {
  if (!copied.value) return null;
  return html`<div class="copied-toast">✓ copied</div>`;
}

// Before the first render; the boot try/catch below reports its own catch through this.
const reportCaught = installCrashReport(onRequestSettled);

// --- boot: probe the bridge; request-guard.ts admits this page or answers 403 ---
// The static boot spinner in index.html owns the screen during this probe. We delay
// Preact's first render() until the probe resolves so its first paint is already the
// list/unavailable screen — never a second spinner that would replace the static one and
// restart its animation (the flicker). After boot, the in-app Spinner covers a Retry.
let booted = false;
function boot() {
  if (booted) return;
  booted = true;
  loadingAuth.value = false;
  const root = document.getElementById("app");
  if (root) render(html`<${App} />`, root);
}

// Stale-while-revalidate boot: iOS evicts the backgrounded page constantly, so the most
// common interaction — reopen after minutes — used to boot from a blank spinner. Paint
// the last-persisted list immediately and let the auth probe below reconcile: a fresh
// snapshot replaces it in place, and a 403 flips authed → the unavailable screen.
try {
  if (paintSavedSessions()) {
    restoreLastOpen();
    boot();
  }
} catch (e) {
  // The first render threw on the saved list: the probe below still runs and persists a fresh one.
  reportCaught(e);
}

// From navigation start (a cold PWA launch) to a current session list; `snapshot`: the
// cached list painted first. `loadedHidden`: iOS loaded the page in the background, so `ms`
// includes time nobody was looking — measure those from foreground (sinceForegroundMs).
startWait(
  "boot",
  { snapshot: authed.value, ...(document.visibilityState !== "visible" && { loadedHidden: true }) },
  Math.round(performance.timeOrigin),
);
/** @type {number | undefined} */
let bootTimeout;
refreshRepos();
refreshSessions()
  .then(() => {
    clearTimeout(bootTimeout);
    if (authed.value) {
      restoreLastOpen(); // no saved list painted it above; a deep link or tap below wins
      applyDeepLink();
      followNotificationTap(); // also clears the shade + badge
      connectStream(); // its open fetches the composer button's config (refreshComposerConfig)
      initPush();
    }
  })
  .finally(boot);

// Timeout: if the probe hangs >20s, give up the spinner and show the unavailable screen.
bootTimeout = setTimeout(() => {
  if (!authed.value) error.value = "connection timeout";
  boot();
}, 20000);
