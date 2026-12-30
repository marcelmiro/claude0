// PROTOTYPE (branch prototype/wide-screens): the large-screen layout, one app for iPad and Mac.
// Left, the inbox as the tmux sidebar has it (src/sidebar/rows.ts: its sections, order, marks and
// ages), plus what a terminal can't draw. The rest of the screen is the conversation. A pull
// request is a glance in the header. `?variant=now` is today's layout, to compare.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { effect, signal } from "@preact/signals";
import { html } from "./markup.js";
import {
  diffView,
  error,
  filesView,
  inboxStale,
  isDesk,
  launching,
  launchNotice,
  openSubagent,
  pickerLaunch,
  railHidden,
  railPeek,
  redesign,
  selectedId,
  sessions,
  setVariant,
  showHistory,
  showNewSession,
  wide,
  windowWidth,
  showAgents,
} from "./state.js";
import { homeRows, homeSection } from "./session-format.js";
import { closeSubagent, open } from "./data.js";
import { BackgroundWork, SubagentView } from "./agents.js";
import { DiffView, FilesView } from "./files.js";
import { Pages } from "./pages.js";
import { History, leaveSearch, openHistory, RepoFilter, searchField } from "./history.js";
import { launchSession, NewSession, openNewSession, pickerField } from "./new-session.js";
import { SessionFailures } from "./send-failures.js";
import { ConnPill } from "./waiting.js";
import { Detail } from "./detail.js";
import { OpenPrs } from "./pr.js";
import { enablePush, pushEligible } from "./push.js";
import { CROSS, ListBar, Row } from "./rows.js";
import "./keys.js";
import "./keyboard.js";

/** @typedef {import("../../types").SessionRow} SessionRow */

// --- page-level state the layout drives ---------------------------------------------------
if (typeof document !== "undefined") {
  effect(() => {
    const root = document.documentElement;
    root.classList.toggle("redesign", redesign.value);
    root.classList.toggle("wide", wide.value);
    root.classList.toggle("desk", isDesk);
    root.classList.toggle("norail", railHidden.value);
    root.classList.toggle("railpeek", railPeek.value);
  });
}

// --- the list ----------------------------------------------------------------------------
function groups() {
  const rows = homeRows(sessions.value);
  /** @param {string} key */
  const of = (key) => rows.filter((s) => homeSection(s) === key);
  return {
    needs: of("needs-you"),
    running: of("running"),
    parked: of("parked"),
    recent: of("done"),
  };
}

/** What the fold hides, by kind; a tap goes to the first of the most urgent. @param {{ root: import("preact").RefObject<HTMLDivElement> }} props */
function Below({ root }) {
  const hidden = () => {
    // A row counts as hidden once the bar covers most of it; on the iPhone the bar also clears the home bar.
    const bar = root.current?.parentElement?.querySelector(".fbelow")?.clientHeight ?? 44;
    const floor = (root.current?.getBoundingClientRect().bottom ?? 0) - bar + 20;
    return [...(root.current?.querySelectorAll(":is(.frow.needs-you, .frow.running):not(.sel)") ?? [])].filter(
      (r) => r.getBoundingClientRect().bottom > floor,
    );
  };
  const KINDS = /** @type {const} */ ([".approve", ".answer", ".new:not(.stop)", ".running:not(.new, .stop)"]);
  const [n, setN] = useState("0 0 0 0");
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const count = () => {
      const rows = hidden();
      setN(KINDS.map((k) => rows.filter((r) => r.matches(k)).length).join(" "));
    };
    count();
    el.addEventListener("scroll", count, { passive: true });
    const seen = new ResizeObserver(count);
    seen.observe(el);
    for (const part of el.children) seen.observe(part);
    return () => (el.removeEventListener("scroll", count), seen.disconnect());
  }, [sessions.value, selectedId.value]);
  const [approve = 0, answer = 0, unread = 0, running = 0] = n.split(" ").map(Number);
  if (!approve && !answer && !unread && !running) return null;
  const go = () => {
    const rows = hidden();
    KINDS.map((k) => rows.find((r) => r.matches(k)))
      .find(Boolean)
      ?.scrollIntoView({ block: "center" });
  };
  return html`<button class="fbelow" onClick=${go}>↓
    ${
      [
        approve > 0 && html`<b>${approve} to approve</b>`,
        answer > 0 && html`<b>${answer} to answer</b>`,
        unread > 0 && html`<span>${unread} unread</span>`,
        running > 0 && html`<span class="run">${running} running</span>`,
      ]
        .filter(Boolean)
        .slice(0, 3) /* the list is no wider */
    }
  </button>`;
}

/** Every section and its rows, the same on every device. */
function Sections() {
  const g = groups();
  /** @param {string} key @param {string} title @param {number} count @param {SessionRow[]} rows */
  const section = (key, title, count, rows) =>
    html`<div class=${`fgroup ${key}`} key=${key}><div class=${`fhead${count ? "" : " none"}`}>${title} <span>${count}</span></div>${rows.map((s) => html`<${Row} s=${s} key=${s.id} />`)}</div>`;
  return html`<div class="fsections">
    ${section("needs", "Needs you", g.needs.length, g.needs)}
    ${section("runs", "Running", g.running.length, g.running)}
    ${section("park", "Parked", g.parked.length, g.parked)}
    ${g.recent.length > 0 && section("rec", "Recent", g.recent.length, g.recent)}
  </div>`;
}

// Asked once, at the list's foot, where it moves no row; put away, a search for it still finds it.
const ASKED_KEY = "proto-notifications-put-away";
const asked = signal(typeof document !== "undefined" && localStorage.getItem(ASKED_KEY) === "1");
function NotifyAsk() {
  if (!pushEligible.value || asked.value) return null;
  const putAway = () => ((asked.value = true), localStorage.setItem(ASKED_KEY, "1"));
  return html`<div class="nask">
    <button onClick=${() => void enablePush()}>Notifications are off. <b>Turn on</b></button>
    <button class="iconbtn" onClick=${putAway} aria-label="Not now">${CROSS}</button>
  </div>`;
}

function Inbox() {
  const n = launchNotice.value;
  const starting = pickerLaunch.value && !pickerLaunch.value.error && !showNewSession.value ? pickerLaunch.value.label : launching.value;
  const root = useRef(/** @type {HTMLDivElement | null} */ (null));
  // The row of what is open comes into view, however it was opened; after that the list stays put. Before
  // it is painted, or a list that opens on a session would show its top first.
  const sel = selectedId.value;
  const listed = sessions.value.some((s) => s.id === sel);
  const asks = pushEligible.value && !asked.value; // the bar for it comes later, and takes its height off the list
  useLayoutEffect(() => {
    if (wide.value && listed) root.current?.querySelector(".frow.sel")?.scrollIntoView({ block: "nearest" });
  }, [sel, listed, asks]);
  return html`<div class="focus">
    <div class="fwrap">
      <div class="flist" ref=${root}>
        <div>
          ${error.value && html`<div class="err">${error.value}</div>`}
          ${starting && html`<div class="fnote" role="status">Starting ${starting}…</div>`}
          ${inboxStale.value && html`<div class="staleband">The list is out of date. Showing the last known state.</div>`}
          ${n && html`<button class="fnotice" onClick=${() => ((launchNotice.value = null), n.error ? void launchSession(n.repo) : n.sessionId && open(n.sessionId, { blank: true }))}>${n.error ? `${n.error} · retry` : `${n.label} is ready · open`}</button>`}
          <${Sections} />
        </div>
      </div>
      <${Below} root=${root} />
    </div>
    <${NotifyAsk} />
    <${SessionFailures} />
  </div>`;
}

// --- the pages ---------------------------------------------------------------------------
/** The bar never moves: search and the new session picker take the list's place under it. */
function ListPane() {
  const picking = showNewSession.value;
  const searching = showHistory.value;
  const close = () => (picking ? (showNewSession.value = false) : (showHistory.value = false));
  return html`<${ListBar} field=${picking ? pickerField() : searchField()} open=${picking || searching} onSearch=${openHistory} onLeave=${searching && !picking ? leaveSearch : undefined} onNew=${openNewSession} onClose=${close}>
      ${!picking && (searching ? html`<${RepoFilter} />` : html`<${ConnPill} list=${true} />`)}
    <//>
    <${Pages} pages=${[
      { key: "inbox", view: html`<${Inbox} />` },
      searching && { key: "search", view: html`<${History} />`, back: () => (showHistory.value = false), fade: true },
      picking && { key: "new", view: html`<${NewSession} />`, back: () => (showNewSession.value = false), fade: true },
    ]} />`;
}
export const Home = () => html`<div class="screen home"><${ListPane} /></div>`;

/** What opens over a session, on every device. */
export const sessionPages = () => [
  filesView.value && { key: "files", view: html`<${FilesView} prs=${html`<${OpenPrs} />`} />`, back: () => (filesView.value = false) },
  diffView.value && { key: "diff", view: html`<${DiffView} />`, back: () => (diffView.value = null) },
  showAgents.value && { key: "work", view: html`<${BackgroundWork} />`, back: () => (showAgents.value = false) },
  openSubagent.value && { key: "agent", view: html`<${SubagentView} />`, back: closeSubagent },
];

const Empty = () =>
  html`<div class="wempty"><span class="bykey">⌘] opens the next session</span><span class="bytouch">Pick a session</span></div>`;

export function WideApp() {
  void windowWidth.value;
  return html`<div class="wide-root">
    <nav class="rail" aria-label="Sessions"><${ListPane} /></nav>
    <main class="main">
      <${Pages} of=${selectedId.value} pages=${[{ key: "session", view: selectedId.value ? html`<${Detail} />` : html`<${Empty} />` }, ...sessionPages()]} />
    </main>
  </div>`;
}

export function WideOverlays() {
  return (
    windowWidth.value >= 900 &&
    !wide.value &&
    html`<button class="proto-switch" onClick=${() => setVariant("new")}>Back to the new layout</button>`
  );
}
