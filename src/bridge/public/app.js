// No build step: the browser loads these modules as they are. No login: request-guard.ts admits
// same-origin requests from the tailnet owner.
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { html } from "./markup.js";
import { authed, connected, error, goneOn, loadingAuth, screenOnTop, selectedId, toast, wide } from "./state.js";
import { refreshRepos } from "./repos.js";
import { NO_RESPONSE, onRequestSettled, startWait } from "./net.js";
import { installCrashReport } from "./crash.js";
import { back, paintSavedSessions, refreshSessions, restoreLastOpen } from "./data.js";
import { applyDeepLink, followNotificationTap, initPush } from "./push.js";
import { connect, connectStream } from "./stream.js";
import { Lightbox } from "./lightbox.js";
import "./session-menu.js";
import { preloadHistory, searchAsBefore } from "./history.js";
import { pickerAsBefore } from "./new-session.js";
import { Detail } from "./detail.js";
import { applyUpdate, updateReady, updating } from "./update.js";
import { Home, sessionPages, WideApp } from "./wide.js";
import { leave, Pages } from "./pages.js";
import { onward } from "./next-page.js";
import { notify, toastHover } from "./feedback.js";
import { confirmSends } from "./confirm-sends.js";
import { traceCatch } from "./trace.js";

// Mirrors the static boot spinner in index.html exactly, so it doesn't jump or restart
// mid-spin when Preact mounts over it.
function Spinner() {
  return html`
    <div class="center">
      <div class="spinner"></div>
      <div class="loadtext">connecting</div>
    </div>
  `;
}

function Unavailable() {
  return html`
    <div class="center login">
      <h1 class="brand">portkey</h1>
      <div class="err">${error.value || NO_RESPONSE}</div>
      <button class="primary" onClick=${connect}>Retry</button>
    </div>
  `;
}

/** One page at a time: the list, the session over it, and what opens over that. */
function PhoneApp() {
  return html`<${Pages} pages=${[
    { key: "home", view: html`<${Home} />` },
    selectedId.value && { key: `session${goneOn.value}`, view: html`<${Detail} />`, back, onward },
    ...sessionPages(),
  ]} />`;
}

function App() {
  if (loadingAuth.value) return html`<${Spinner} />`;
  if (!authed.value) return html`<${Unavailable} />`;
  const top = screenOnTop();
  const screen = wide.value ? html`<${WideApp} />` : html`<${PhoneApp} />`;
  // A failed fetch stays until a refresh succeeds; a dropped stream is transient. Home and a
  // session say it in their ConnPill instead.
  const pillOnScreen = !!wide.value || top === "session" || top === "home";
  const banner = pillOnScreen ? null : error.value === NO_RESPONSE ? NO_RESPONSE : !connected.value ? "reconnecting…" : null;
  // A newer shell build is active in the worker (update.js): the reload paints it from the cache.
  const t = toast.value;
  const said = t
    ? html`<${Toast} key="said" text=${t.text} failed=${t.failed} button=${t.undo && { label: "Undo", run: () => (notify(""), t.undo?.()) }} hover=${toastHover} />`
    : updateReady.value &&
      html`<${Toast} key="update" text=${updating.value ? "Updating…" : "Portkey updated"} button=${!updating.value && { label: "Reload", run: applyUpdate }} />`;
  return html`${screen}${banner && html`<div class="offline">${banner}</div>`}${said}<${Lightbox} />`;
}

/** @param {{ text: string, failed?: boolean, button?: { label: string, run: () => unknown } | null | false, hover?: typeof toastHover }} props */
function Toast({ text, failed, button, hover }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el) return;
      el.style.animation = "none"; // drawn again, it would come in again
      leave(el, () => el.animate([{}, { opacity: 0 }], { duration: 140, fill: "both" }));
    };
  }, []);
  // Over the message box wherever it goes: it grows with its text, rides the keyboard and moves with the
  // list, and a toast can outlive the session it came up in. The CSS has where it goes without one.
  useLayoutEffect(() => {
    let live = true;
    const follow = () => {
      const el = ref.current;
      if (!live || !el) return;
      const r = document.querySelector(".page:not([inert]) .dock .composerwrap, .main .dock .composerwrap")?.getBoundingClientRect();
      const left = r?.width ? `${r.left + r.width / 2}px` : "";
      const bottom = r?.width ? `${innerHeight - r.top + 10}px` : "";
      if (el.style.left !== left) el.style.left = left;
      if (el.style.bottom !== bottom) el.style.bottom = bottom;
      if (hover) requestAnimationFrame(follow);
      else setTimeout(follow, 200); // the update notice stays up for as long as it is ignored
    };
    follow();
    return () => void (live = false);
  }, []);
  return html`<div class=${`toast${failed ? " failed" : ""}`} role=${failed ? "alert" : "status"} ref=${ref} ...${hover}><span>${text}</span>${button && html`<button onClick=${button.run}>${button.label}</button>`}</div>`;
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

function asBefore() {
  restoreLastOpen();
  searchAsBefore();
  pickerAsBefore();
}

// iOS evicts the backgrounded page constantly, so a reopen would start from a blank spinner. Paint
// the saved list now; the probe below replaces it, or a 403 flips to the unavailable screen.
try {
  if (paintSavedSessions()) {
    asBefore();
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
confirmSends();
const PRELOAD_AFTER_MS = 2000; // the session on screen loads first
/** @type {number | undefined} */
let bootTimeout;
void refreshRepos();
void refreshSessions()
  .then(() => {
    clearTimeout(bootTimeout);
    if (authed.value) {
      asBefore(); // a deep link or tap below wins
      applyDeepLink();
      void followNotificationTap(); // also clears the shade + badge
      connectStream(); // its open fetches the composer button's config (refreshComposerConfig)
      void initPush();
      setTimeout(preloadHistory, PRELOAD_AFTER_MS);
    }
  })
  .finally(boot);

bootTimeout = setTimeout(() => {
  if (!authed.value) error.value = "connection timeout";
  boot();
}, 20000);
