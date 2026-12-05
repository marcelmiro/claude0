// What a screen shows while it waits on the network (shared/wait-state.js): the
// connection pill, the thread skeleton, and the sending and running tags.
import { useEffect, useState } from "preact/hooks";
import { connectionState, offlineLabel, sendingLabel, QUIET_MS } from "/wait-state.js";
import { html } from "./markup.js";
import { connected } from "./state.js";
import { linkDeadSince } from "./net.js";
import { listConfirmedAt, listUnconfirmedSince, threadUnconfirmedSince } from "./data.js";
import { streamLostAt } from "./stream.js";
import { fmtElapsed, useTick } from "./turn.js";

// The one place a screen talks about the connection (docs/portkey.md § Wait states): a peach
// "syncing" pill once the shown data has been unconfirmed for 1.5s, a red "offline" one on
// evidence the link is down (`connectionState`). `list`: Home's, which adds how old the
// list is; the session title row has no room for it.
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

// A thread with nothing to show yet: its shape, still, in the thread's own layout — never
// words about the connection (ConnPill has those), so it reads the same slow or offline.
// Held back 300ms so a fast load never flashes it.
/** @type {[string, number, number][]} */
const THREAD_SKELETON = [["assistant", 72, 2], ["user", 46, 1], ["assistant", 84, 3], ["user", 58, 1]];
export function ThreadSkeleton() {
  const [on, set] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => set(true), 300);
    return () => clearTimeout(id);
  }, []);
  if (!on) return null;
  return html`<div class="thread-skeleton" role="status" aria-label="loading">${THREAD_SKELETON.map(
    ([who, width, lines], i) =>
      html`<div class=${`sk ${who}`} style=${`width:${width}%`} key=${i}>${Array.from(
        { length: lines },
        (_, l) => html`<span style=${`width:${l === lines - 1 && lines > 1 ? 60 : 100}%`} key=${l}></span>`,
      )}</div>`,
  )}</div>`;
}

// Tag on an optimistic send (in its bubble, or under an attachment-only send's images) that
// appears only after the send has lingered (`sendingLabel`) — on the happy path the bridge
// confirms within a second and the tag never shows. `since`: when it was sent (mount time
// when the caller has none).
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

export function RunningTag({ since }) {
  useTick(true);
  return html`<div class="queuedtag"><span class="livedot">⦿</span> running · ${fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)))}</div>`;
}
