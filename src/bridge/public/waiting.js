import { useEffect, useState } from "preact/hooks";
import { connectionState, offlineLabel } from "/wait-state.js";
import { html } from "./markup.js";
import { connected } from "./state.js";
import { foregroundAt, linkDeadSince, linkRefused } from "./net.js";
import { listConfirmedAt, listUnconfirmedSince, threadUnconfirmedSince } from "./data.js";
import { streamLostAt } from "./stream.js";
import { fmtElapsed, useTick } from "./turn.js";

// The one place a screen talks about the connection (docs/portkey.md § Wait states). `list`:
// Home's, which adds how old the list is; the session title row has no room for it.
/** @param {{ list?: boolean }} props */
export function ConnPill({ list }) {
  useTick(true);
  const now = Date.now();
  const state = connectionState({
    now,
    unconfirmedSince: list ? listUnconfirmedSince : threadUnconfirmedSince,
    deadSince: linkDeadSince.value,
    refused: linkRefused.value,
    returnedAt: foregroundAt,
    streamDownSince: connected.value ? 0 : streamLostAt,
  });
  if (!state) return null;
  if (state === "syncing") return html`<span class="connpill">syncing</span>`;
  return html`<span class="connpill down">${list ? offlineLabel(listConfirmedAt, now) : "offline"}</span>`;
}

// Never says anything about the connection (ConnPill does), and waits 300ms so a fast load never
// flashes it. Lines where the end of a reply is about to be, fading out upwards. Widths in %.
const REPLY_TAIL = [[62], [96, 90, 58], [93, 97, 84, 40], [88, 52]];
export function ThreadSkeleton() {
  const [on, set] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => set(true), 300);
    return () => clearTimeout(id);
  }, []);
  if (!on) return null;
  return html`<div class="thread-skeleton" role="status" aria-label="loading">
    ${REPLY_TAIL.map((para, p) => html`<p key=${p}>${para.map((w, l) => html`<span style=${`width:${w}%`} key=${l}></span>`)}</p>`)}
  </div>`;
}

/** In Claude's queue: a message is read between two steps of its work, a command runs after it. Said from the start, so the bubble doesn't grow once it is confirmed. @param {{ command?: boolean, starting?: boolean }} props */
export const QueuedTag = ({ command, starting }) =>
  html`<div class="queuedtag held"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg>${starting ? "Running" : command ? "Runs when Claude is done" : "Claude reads this next"}</div>`;

/** @param {{ since: number }} props */
export function RunningTag({ since }) {
  useTick(true);
  return html`<div class="queuedtag">Running · ${fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)))}</div>`;
}
