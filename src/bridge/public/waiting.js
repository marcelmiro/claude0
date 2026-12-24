import { useEffect, useState } from "preact/hooks";
import { connectionState, offlineLabel, sendingLabel, QUIET_MS } from "/wait-state.js";
import { html } from "./markup.js";
import { connected } from "./state.js";
import { linkDeadSince } from "./net.js";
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
    streamDownSince: connected.value ? 0 : streamLostAt,
  });
  if (!state) return null;
  if (state === "syncing") return html`<span class="connpill">syncing</span>`;
  return html`<span class="connpill down">${list ? offlineLabel(listConfirmedAt, now) : "offline"}</span>`;
}

// Never says anything about the connection (ConnPill does), and waits 300ms so a fast load never
// flashes it. The shape is what an opened session almost always shows: the tail of one assistant
// reply taller than the screen. Line widths in %, paragraph by paragraph.
const REPLY_TAIL = [
  [91, 84, 88, 47],
  [86, 92, 79, 90, 38],
  [77, 89, 85, 56],
  [92, 81, 64],
  [88, 90, 33],
];
export function ThreadSkeleton() {
  const [on, set] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => set(true), 300);
    return () => clearTimeout(id);
  }, []);
  if (!on) return null;
  return html`<div class="thread-skeleton" role="status" aria-label="loading">
    <div class="sk assistant">${[...REPLY_TAIL, ...REPLY_TAIL].map(
      (para, p) => html`<p key=${p}>${para.map((w, l) => html`<span style=${`width:${w}%`} key=${l}></span>`)}</p>`,
    )}</div>
  </div>`;
}

/** @param {{ since?: number }} props */
export function SendingTag({ since }) {
  const [mounted] = useState(() => Date.now());
  const t0 = since || mounted;
  const [, bump] = useState(0);
  const label = sendingLabel(Date.now() - t0);
  useEffect(() => {
    const id = setTimeout(() => bump((n) => n + 1), label ? 1000 : Math.max(0, t0 + QUIET_MS - Date.now()));
    return () => clearTimeout(id);
  });
  return label ? html`<div class="queuedtag">${label}</div>` : null;
}

/** @param {{ since: number }} props */
export function RunningTag({ since }) {
  useTick(true);
  return html`<div class="queuedtag"><span class="livedot">⦿</span> running · ${fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)))}</div>`;
}
