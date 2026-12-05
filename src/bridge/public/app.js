// Claude0 (portkey) mobile bridge UI — Preact + signals + htm, no build step. No login:
// the bridge admits same-origin requests from the tailnet owner (request-guard.ts).
import { h, render } from "preact";
import { useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { signal, effect } from "@preact/signals";
import htm from "htm";
import { Marked } from "marked";
// Same module the TUI uses (core/status.ts imports it directly), served unbuilt.
import { formatTimeAgo } from "/time-ago.js";
// Unified-patch parser, served unbuilt and covered by shared/diff-lines.test.ts.
import { parseDiffLines, narrowIndent } from "/diff-lines.js";
// Wake countdown — the same module the Mac sidebar renders from (sidebar/ansi.ts).
import { formatWakeIn } from "/wake-format.js";
import { formatWakeAbs } from "/wake-abs.js";
// Notification-tap attribution, served unbuilt and covered by shared/tap-target.test.ts.
import { tapTarget } from "/tap-target.js";
// Stream-event apply logic (versioned state push), served unbuilt and covered by
// shared/sync.test.ts.
import { applyTranscriptEvent, overlayResolved, displaySection, landedSends, newestTurnAt, withBangPrefix, isCompactCommand } from "/sync.js";
import { attachedFileNames, stripAttachmentPrefix, withSkill } from "/message-text.js";
// Tunnel-wake recovery decisions (burst retry + fetch timeouts), served unbuilt
// and covered by shared/reconnect.test.ts.
import { burstAction, withTimeout } from "/reconnect.js";
// Network failure trace entries, covered by shared/net-trace.test.ts.
import { fetchFailure, streamGap, appendCapped, waitEntry } from "/net-trace.js";
// Whether a send replaces the Mac draft — the same rule the send pre-flight applies.
import { replacesDraft } from "/mac-draft.js";

const html = htm.bind(h);

// --- Device identity (per-device Web Push routing) ---------------------------
// A stable per-device id: the bridge records which device drove each action and
// pushes only to that device (and only while it isn't watching live via SSE).
const DEVICE_ID = (() => {
  try {
    let id = localStorage.getItem("claude0-device");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("claude0-device", id);
    }
    return id;
  } catch {
    return crypto.randomUUID(); // private mode — a per-load id still routes correctly
  }
})();
// Every request carries the device header AND a default abort timeout — patched
// once here rather than threading a wrapper through every call site. Headers()
// normalizes whatever shape the call site passed (plain object, Headers, or
// none). The SSE URL uses a query param instead (EventSource can't set headers).
// The timeout exists because a waking Tailscale tunnel black-holes traffic: an
// untimed fetch then hangs for the platform default (60s+ on iOS), pinning stale
// UI long past the point retrying would have worked. Call sites that are
// legitimately slow (endpoints shelling out to git/gh, session launches, image
// uploads) pass their own longer signal, which wins.
const API_TIMEOUT_MS = 12_000;
const SLOW_API_TIMEOUT_MS = 30_000;
const slowTimeout = () => AbortSignal.timeout(SLOW_API_TIMEOUT_MS);
const FILE_SEND_TIMEOUT_MS = 5 * 60_000;
const MAX_FILE_BYTES = 30 * 1024 * 1024; // under the bridge's 32MB request cap, with room for the rest
const rawFetch = window.fetch.bind(window);
// A rejected request got no HTTP response at all — the tunnel, not the bridge (a dead
// bridge behind Tailscale serve answers 502).
const NO_RESPONSE = "no response (network)";
let apiInFlight = 0; // gates transcript images (pumpImages) until the app's own requests settle
let apiSettledAt = 0;
window.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers || {});
  headers.set("x-claude0-device", DEVICE_ID);
  const startedAt = Date.now();
  const opts = withTimeout({ ...init, headers }, API_TIMEOUT_MS);
  const traced = (extra) =>
    traceNet(fetchFailure({ url: typeof input === "string" ? input : input.url, method: init.method || "GET", startedAt, now: Date.now(), signal: opts.signal, ...extra, ...pageContext() }));
  apiInFlight++;
  return rawFetch(input, opts)
    .then(
      (r) => {
        if (r.status >= 500) traced({ status: r.status });
        else flushNetTrace();
        protoDeadAt.value = 0; // PROTOTYPE: anything answered → the link works
        return r;
      },
      (error) => {
        traced({ error });
        if (error && (error.name === "TimeoutError" || error.name === "TypeError")) protoDeadAt.value ||= Date.now(); // PROTOTYPE
        throw error;
      },
    )
    .finally(() => {
      apiInFlight--;
      apiSettledAt = Date.now();
      pumpImages();
    });
};

// Network trace (docs/portkey.md § Network trace): failures can't be reported while the
// network is down, so they queue in localStorage (surviving iOS evicting the page) and
// flush to the bridge log on the next request that gets through.
const NET_TRACE_KEY = "claude0-net-trace";
let foregroundAt = Date.now();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) foregroundAt = Date.now();
});
const pageContext = () => ({ hidden: document.hidden, foregroundAt, online: navigator.onLine });
function readNetTrace() {
  try {
    return JSON.parse(localStorage.getItem(NET_TRACE_KEY) || "[]");
  } catch {
    return [];
  }
}
function traceNet(entry) {
  if (!entry) return;
  try {
    localStorage.setItem(NET_TRACE_KEY, JSON.stringify(appendCapped(readNetTrace(), entry)));
  } catch {
    /* private mode / quota — tracing is best-effort */
  }
}
let netTraceFlushing = false;
async function flushNetTrace() {
  if (netTraceFlushing) return;
  const sent = readNetTrace();
  if (!sent.length) return;
  netTraceFlushing = true;
  try {
    const r = await rawFetch("/net/trace", {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude0-device": DEVICE_ID },
      body: JSON.stringify(sent),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    // Drop only what was sent: failures recorded meanwhile stay queued.
    if (r.ok) localStorage.setItem(NET_TRACE_KEY, JSON.stringify(readNetTrace().slice(sent.length)));
  } catch {
    /* still down — the queue waits for the next success */
  } finally {
    netTraceFlushing = false;
  }
}

// Load timing (docs/portkey.md § Load timing): how long each wait the user sits through
// takes — opening a session, coming back to the app, the first launch, a send — riding
// the trace queue above as `kind: "wait"` entries. A wait cut short (another screen, the
// app backgrounded) is recorded with that outcome, so abandoned slow waits still count.
const waits = new Map(); // what → { startedAt, ctx, marks }
function startWait(what, ctx = {}, startedAt = Date.now()) {
  endWait(what, "left");
  waits.set(what, { startedAt, ctx, marks: {} });
}
function markWait(what, step) {
  const w = waits.get(what);
  if (w && !(step in w.marks)) w.marks[step] = Date.now() - w.startedAt;
}
function endWait(what, outcome = "ok") {
  const w = waits.get(what);
  if (!w) return;
  waits.delete(what);
  traceNet(waitEntry({ what, startedAt: w.startedAt, now: Date.now(), outcome, marks: w.marks, ctx: w.ctx, foregroundAt, online: navigator.onLine }));
}
// A send from tap to the thread showing it (`outcome` "queued": to Claude's queue showing
// it instead). `ack`: the bridge had typed it. `queued`: Claude queued it behind a running
// turn, so `ms` includes that wait. Never the text.
function sendWait(p, outcome) {
  if (!p.sentAt) return;
  const t = p.text.trim();
  const sort = t.startsWith("!") ? "bash" : isSlashCommand(t) ? "command" : "prompt";
  traceNet(waitEntry({ what: "send", startedAt: p.sentAt, now: Date.now(), outcome, marks: p.ackMs != null ? { ack: p.ackMs } : {}, ctx: { sort, queued: !!p.queued }, foregroundAt, online: navigator.onLine }));
}
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  hiddenAt = Date.now();
  for (const what of [...waits.keys()]) endWait(what, "hidden");
});

// ===== PROTOTYPE (branch prototype/wait-states) — wait-state variants =====
// Variant "0" = production as shipped; "A" = the status word sits in the screen's title
// row (the dock's title on a session, beside "portkey" on Home); "B" = where you act:
// the composer's placeholder on a session, a line on Home's bottom edge. Both share the rule: nothing for the first 1.5s, then
// "syncing", then "offline · as of HH:MM" once a request has died (12s timeout) or the
// stream has been down 12s; sends say "sending" from 1.5s and tick from 12s. Switch with the ◐ tab.
const PROTO_SHOTS = new URLSearchParams(location.search).get("v");
if (PROTO_SHOTS) localStorage.setItem("proto-variant", PROTO_SHOTS);
const PROTO_VARIANT = signal(localStorage.getItem("proto-variant") || "A");
let protoTxSince = 0; // the open thread went unconfirmed at (0 = confirmed)
const protoTxAt = new Map(); // session id → last confirmed at
let protoListSince = 0;
const protoDeadAt = signal(0); // a request got no response at all, and none has been answered since
let protoListAt = Number(localStorage.getItem("claude0-sessions-at")) || 0;
const PROTO_QUIET_MS = 1500;
const PROTO_OFFLINE_MS = 12_000;
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
// What the screen in front of you can claim: null (current), "syncing", or
// { offline: true, asOf } — the stream being down counts as unconfirmed from when it dropped.
function protoConnState(now = Date.now()) {
  // Offline needs evidence — a request that got no response at all, or the stream down
  // 12s — never elapsed time alone: a slow link still answering (10-13s launches on the
  // iPhone with no outage) stays "syncing".
  const onSession = !!selectedId.value;
  let since = onSession ? protoTxSince : protoListSince;
  const streamDown = !connected.value && streamDownAt;
  if (streamDown) since = since ? Math.min(since, streamDownAt) : streamDownAt;
  const dead = error.value === NO_RESPONSE || !!protoDeadAt.value || (streamDown && now - streamDownAt >= PROTO_OFFLINE_MS);
  if (!since && !dead) return null;
  const waited = since ? now - since : 0;
  if (!dead && waited < PROTO_QUIET_MS) return null;
  if (dead) {
    const asOf = onSession ? protoTxAt.get(selectedId.value) : protoListAt;
    return { offline: true, asOf };
  }
  return "syncing";
}
function ProtoConnText({ state, short }) {
  if (!state) return null;
  if (state === "syncing") return html`<span class="pc-muted">syncing</span>`;
  return html`<span class="pc-strong">offline</span>${state.asOf && !short ? html`<span class="pc-muted"> · as of ${hhmm(state.asOf)}</span>` : null}`;
}
// Variant A: the word in the title row (just the word in the session dock — no room).
// Variant F (final, from the guided session): A's place and rules in production's loud
// peach pill, without the pulsing dot.
function ProtoTitleStatus({ short }) {
  const v = PROTO_VARIANT.value;
  useTick(v === "A" || v === "F");
  if (v !== "A" && v !== "F") return null;
  const st = protoConnState();
  if (!st) return null;
  if (v === "F") {
    // offline is red (a failure, not progress) and says how old what you see is
    if (st === "syncing") return html`<span class="syncing pc-pill">syncing</span>`;
    const age = st.asOf && !short ? formatTimeAgo(st.asOf) : "";
    return html`<span class="syncing pc-pill off">offline${age ? ` · ${age === "now" ? "just now" : `${age} ago`}` : ""}</span>`;
  }
  return html`<span class="pc-title"><${ProtoConnText} state=${st} short=${short} /></span>`;
}
// Board captures: `?v=` picks the variant at load (no on-screen controls in the shots);
// "r" outside a text field runs the foreground resume; `?away=<s>` makes that resume come
// back from that long away (the last confirmed list/thread is that old).
document.addEventListener("keydown", (e) => {
  if (e.key !== "r" || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "")) return;
  const away = Number(new URLSearchParams(location.search).get("away")) * 1000;
  if (away) {
    protoListAt = Date.now() - away;
    if (selectedId.value) protoTxAt.set(selectedId.value, Date.now() - away);
  }
  resync();
});
// Variant B on a session: the composer's placeholder carries it — where you'd act on it,
// gone the moment you type, no layout of its own.
function useProtoPlaceholder() {
  useTick(PROTO_VARIANT.value === "B");
  if (PROTO_VARIANT.value !== "B") return null;
  const st = protoConnState();
  if (!st) return null;
  return st === "syncing" ? "syncing…" : `offline${st.asOf ? ` · as of ${hhmm(st.asOf)}` : ""}`;
}
// An uncached thread says "loading" without moving dots, and stops claiming it once the
// connection is judged gone. In F it says only what's missing — the title pill owns the
// connection state, so the two never say the same thing.
function ProtoEmptyThread() {
  useTick(true);
  const st = protoConnState();
  if (PROTO_VARIANT.value === "F") return html`<${ProtoSkeleton} />`;
  const gone = st && st.offline;
  return html`<div class="typing proto-empty">${gone ? "not loaded — no connection" : "loading"}</div>`;
}
// F: the shape of a thread, still, in the thread's own layout. It never talks about the
// connection (the title pill does), so it stays the same online, slow or offline; shown
// after 300ms so a fast load never flashes it.
const PROTO_SKELETON = [["assistant", 72, 2], ["user", 46, 1], ["assistant", 84, 3], ["user", 58, 1]];
function ProtoSkeleton() {
  const [on, set] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => set(true), 300);
    return () => clearTimeout(id);
  }, []);
  if (!on) return null;
  return html`<div class="proto-skel" aria-label="loading">${PROTO_SKELETON.map(
    ([who, w, lines]) => html`<div class=${`sk ${who}`} style=${`width:${w}%`}>${Array.from({ length: lines }, (_, i) => html`<span style=${`width:${i === lines - 1 && lines > 1 ? 60 : 100}%`}></span>`)}</div>`,
  )}</div>`;
}
// Variant B on Home: one line pinned to the bottom edge.
function ProtoBottomLine() {
  useTick(PROTO_VARIANT.value === "B");
  if (PROTO_VARIANT.value !== "B") return null;
  const st = protoConnState();
  return st ? html`<div class="pc-line"><${ProtoConnText} state=${st} /></div>` : null;
}
// The control tab: variant, simulated network (fixtures bridge, proto-net.ts), reload, and
// the live state behind what the screen shows.
const protoOpen = signal(false);
const protoNet = signal(null);
async function protoSetNet(body) {
  try {
    const r = await rawFetch("/__proto/net", { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined });
    protoNet.value = await r.json();
  } catch {
    protoNet.value = null;
  }
}
function ProtoBar() {
  useTick(protoOpen.value);
  const v = PROTO_VARIANT.value;
  const net = protoNet.value;
  const setV = (x) => {
    PROTO_VARIANT.value = x;
    localStorage.setItem("proto-variant", x);
  };
  if (!protoOpen.value) {
    return html`<button class="proto-tab" onClick=${() => { protoOpen.value = true; protoSetNet(); }}>◐ ${v}</button>`;
  }
  const now = Date.now();
  const st = protoConnState(now);
  const ago = (t) => (t ? `${((now - t) / 1000).toFixed(1)}s` : "—");
  const nets = [["ok", {}], ["slow 4s", { slowMs: 4000 }], ["slow 10s", { slowMs: 10000 }], ["down", {}]];
  return html`<div class="proto-panel">
    <div class="proto-row"><b>variant</b>${["0", "A", "B"].map((x) => html`<button class=${x === v ? "on" : ""} onClick=${() => setV(x)}>${x}</button>`)}</div>
    <div class="proto-row"><b>network</b>${nets.map(([label, extra]) => {
      const mode = label.split(" ")[0];
      const on = net && net.mode === mode && (mode !== "slow" || net.slowMs === extra.slowMs);
      return html`<button class=${on ? "on" : ""} onClick=${() => protoSetNet({ mode, ...extra })}>${label}</button>`;
    })}</div>
    <div class="proto-row"><button onClick=${() => location.reload()}>reload</button><button onClick=${() => { protoOpen.value = false; resync(); }}>resume</button><button onClick=${() => (protoOpen.value = false)}>close</button></div>
    <pre class="proto-state">${[
      `net ${net ? net.mode + (net.mode === "slow" ? " " + net.slowMs + "ms" : "") + " for " + ago(net.since) : "?"}`,
      `shows ${st ? (st === "syncing" ? "syncing" : "offline") : "nothing"}`,
      `thread ${protoTxSince ? "unconfirmed " + ago(protoTxSince) : "confirmed"} · list ${protoListSince ? "unconfirmed " + ago(protoListSince) : "confirmed"}`,
      `stream ${connected.value ? "up" : "down " + ago(streamDownAt)} · error ${error.value || "—"}`,
      `sends ${pendingSends.value.map((p) => (p.ackMs != null ? "acked" : "unacked") + " " + ago(p.sentAt)).join(", ") || "—"}`,
    ].join("\n")}</pre>
  </div>`;
}

// --- Guided session: each step sets the scenario up itself, rings the spot to watch, and
// asks the one question that step settles. Answers log on the bridge as `proto-answer:`.
const protoSleep = (ms) => new Promise((r) => setTimeout(r, ms));
function protoSetVariant(x) {
  PROTO_VARIANT.value = x;
  localStorage.setItem("proto-variant", x);
}
async function protoNetOk() {
  await protoSetNet({ mode: "ok" });
  await refreshSessions(); // an answered request clears the offline evidence
}
async function protoHome() {
  if (selectedId.value) back();
  await protoSleep(300);
}
// Open a session while the link works, so its thread is cached and confirmed.
async function protoOpenCached(id) {
  await protoNetOk();
  await protoHome();
  open(id);
  await protoSleep(1500);
}
async function protoStaleThread(v) {
  protoSetVariant(v);
  await protoOpenCached("docs-pass");
  back();
  await protoSetNet({ mode: "down" });
  await protoSleep(300);
  open("docs-pass");
}
const protoQ = (sel) => () => document.querySelector(sel);
const protoBubble = (text, fallback) => () => {
  const hits = [...document.querySelectorAll(".bubble.user")].filter((b) => b.textContent.includes(text));
  return hits[hits.length - 1] || document.querySelector(fallback);
};
const protoChosen = () => (protoAnswers.value.stale === "B" ? "B" : "A");
const GUIDE = [
  {
    title: "How this works",
    body: "Six situations, taken from your phone's slow and offline moments on Nov 30. Each step sets itself up: it picks the variant, breaks the network, and opens the right screen. Watch the ringed spot; the timer says how long since the step started.",
  },
  {
    title: "Stale thread · variant A",
    body: "The network just died, and you reopened a thread you'd read before. What you see may be out of date. In A, the status shows in the title row.",
    look: "Watch here: 'syncing' after 1.5s, 'offline' once a request dies (~12s)",
    setup: () => protoStaleThread("A"),
    target: protoQ(".navtitle"),
  },
  {
    title: "Stale thread · variant B",
    body: "Same situation in B: the status shows in the message box, where you'd start your reply.",
    look: "Watch here: the placeholder becomes 'syncing…', then 'offline · as of HH:MM'",
    setup: () => protoStaleThread("B"),
    target: protoQ(".composerwrap textarea"),
    ask: { key: "stale", q: "Which would you notice before replying to a stale thread?", options: ["A", "B", "Neither: too quiet"] },
  },
  {
    title: "Sending while offline",
    body: "The network is down and a message is typed for you. Tap send ↑, then watch the bubble for about 30s.",
    look: "Faded with 'sending' from 1.5s, a counter from 12s; at 30s it gives up and the text goes back in the box",
    setup: async () => {
      protoSetVariant(protoChosen());
      await protoOpenCached("docs-pass");
      await protoSetNet({ mode: "down" });
      composerPrefill.value = { text: "guide: sent while offline", sessionId: "docs-pass" };
    },
    target: protoBubble("guide: sent while offline", "button.send"),
    ask: { key: "sending", q: "Did the bubble tell you enough while it waited?", options: ["Yes", "Not enough", "Too much"] },
  },
  {
    title: "The network comes back",
    body: "The link is back. On your phone it gave up at 30s, but the bridge still had the message and typed it in late.",
    look: "Watch here: the message you thought failed lands in the thread",
    setup: async () => {
      await protoNetOk();
    },
    target: protoBubble("guide: sent while offline", ".composerwrap textarea"),
    ask: { key: "late", q: "A message arriving after the app said it failed:", options: ["A real problem: fix it", "Fine as it is"] },
  },
  {
    title: "Slow link: sending",
    body: "The link is slow (4s per request) but working. Tap send ↑ and watch the bubble.",
    look: "Faded until the bridge confirms (~4s), full strength once it reached the Mac, then it lands with a time",
    setup: async () => {
      protoSetVariant(protoChosen());
      await protoOpenCached("docs-pass");
      await protoSetNet({ mode: "slow", slowMs: 4000 });
      composerPrefill.value = { text: "guide: slow link", sessionId: "docs-pass" };
    },
    target: protoBubble("guide: slow link", "button.send"),
    ask: { key: "ack", q: "Did faded → full strength read as 'delivered'?", options: ["Yes, clear", "Didn't notice it", "Noticed, unclear meaning"] },
  },
  {
    title: "Slow link: opening a session",
    body: "The link is very slow (10s per request) and this session was never loaded on this phone.",
    look: "Watch here: a still 'loading', and 'syncing' in the status spot",
    setup: async () => {
      protoSetVariant(protoChosen());
      await protoNetOk();
      await protoHome();
      transcriptCache.delete("api-refactor");
      await protoSetNet({ mode: "slow", slowMs: 10000 });
      open("api-refactor");
    },
    target: () => document.querySelector(".proto-empty") || document.querySelector(".navtitle"),
    ask: { key: "loading", q: "With no animation, does it feel alive or frozen?", options: ["Alive enough", "Looks frozen"] },
  },
  {
    title: "Home after coming back · variant A",
    body: "You switch back to the app during an outage, on Home. In A, the status shows beside the title.",
    look: "Watch here: 'syncing', then 'offline · as of HH:MM'",
    setup: async () => {
      protoSetVariant("A");
      await protoNetOk();
      await protoHome();
      await protoSetNet({ mode: "down" });
      resync();
    },
    target: protoQ(".listhead h1"),
  },
  {
    title: "Home after coming back · variant B",
    body: "Same moment in B: one line pinned to the bottom edge.",
    look: "Watch the bottom edge: the line appears after 1.5s",
    setup: async () => {
      protoSetVariant("B");
      await protoNetOk();
      await protoHome();
      await protoSetNet({ mode: "down" });
      resync();
    },
    target: protoQ(".pc-line"),
    ask: { key: "home", q: "Where should Home show it?", options: ["A: top, beside portkey", "B: bottom line"] },
  },
  {
    title: "Today's version, for contrast",
    body: "Production (0) on the same stale thread: a peach 'syncing' pill from 0.4s, pulsing, and a red banner once a request dies. It's loud on purpose: don't reply to a thread that may be behind.",
    look: "Watch here: the peach pill",
    setup: () => protoStaleThread("0"),
    target: protoQ(".navtitle"),
    ask: { key: "loud", q: "For a thread that isn't confirmed yet:", options: ["Muted, like A/B", "Loud, like today"] },
  },
  {
    title: "Done",
    body: "Thanks — your answers are on the bridge. The network is back to normal; the ◐ tab on the left edge is free play.",
    setup: async () => {
      await protoNetOk();
    },
  },
];
const protoGuideStep = signal(Number(localStorage.getItem("proto-guide-step")) || 0);
const protoGuideReady = signal(false); // this step's setup ran in this page life
const protoGuideBusy = signal(false);
const protoGuideMin = signal(false);
const protoAnswers = signal(JSON.parse(localStorage.getItem("proto-guide-answers") || "{}"));
let protoStepAt = 0;
async function protoRunStep(i) {
  protoGuideStep.value = i;
  localStorage.setItem("proto-guide-step", String(i));
  protoGuideBusy.value = true;
  protoGuideReady.value = false;
  try {
    await GUIDE[i].setup?.();
  } finally {
    protoStepAt = Date.now();
    protoGuideBusy.value = false;
    protoGuideReady.value = true;
  }
}
function protoAnswer(key, answer) {
  protoAnswers.value = { ...protoAnswers.value, [key]: answer };
  localStorage.setItem("proto-guide-answers", JSON.stringify(protoAnswers.value));
  rawFetch("/__proto/answer", { method: "POST", body: JSON.stringify({ key, answer, step: protoGuideStep.value, at: new Date().toISOString() }) }).catch(() => {});
}
function ProtoGuide() {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((n) => n + 1), 250); // keeps the ring on its target through scrolls and reflows
    return () => clearInterval(id);
  }, []);
  const i = protoGuideStep.value;
  const step = GUIDE[i];
  if (!step) return null;
  const busy = protoGuideBusy.value;
  const ready = protoGuideReady.value || !step.setup;
  const el = ready && step.target ? step.target() : null;
  const r = el ? el.getBoundingClientRect() : null;
  const onScreen = r && r.width > 0 && r.bottom > 0 && r.top < innerHeight;
  const cardAtBottom = onScreen && r.top + r.height / 2 < innerHeight / 2;
  const secs = ready && step.setup ? Math.floor((Date.now() - protoStepAt) / 1000) : null;
  const next = () => (i + 1 < GUIDE.length ? protoRunStep(i + 1) : null);
  if (protoGuideMin.value) {
    return html`<button class="guide-pill" onClick=${() => (protoGuideMin.value = false)}>guide ${i}/${GUIDE.length - 1}${secs != null ? ` · ${secs}s` : ""}</button>${onScreen && html`<div class="guide-ring" style=${`left:${r.left - 6}px;top:${r.top - 6}px;width:${r.width + 12}px;height:${r.height + 12}px`}></div>`}`;
  }
  const answered = step.ask ? protoAnswers.value[step.ask.key] : null;
  return html`
    ${onScreen &&
    html`<div class="guide-ring" style=${`left:${r.left - 6}px;top:${r.top - 6}px;width:${r.width + 12}px;height:${r.height + 12}px`}></div>
      ${step.look &&
      html`<div class="guide-look" style=${r.top > 90 ? `left:12px;right:12px;bottom:${innerHeight - r.top + 12}px` : `left:12px;right:12px;top:${r.bottom + 12}px`}>${step.look}</div>`}`}
    <div class=${"guide-card" + (cardAtBottom ? " bottom" : "")}>
      <div class="guide-meta">
        <span>${i === 0 ? "guide" : `step ${i}/${GUIDE.length - 1}`}${secs != null ? ` · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : ""}</span>
        <button onClick=${() => (protoGuideMin.value = true)} aria-label="Minimize guide">–</button>
      </div>
      <div class="guide-title">${step.title}</div>
      <div class="guide-body">${busy ? "setting up…" : step.body}</div>
      ${step.look && ready && !onScreen && html`<div class="guide-body guide-hint">${step.look}</div>`}
      ${step.ask && ready &&
      html`<div class="guide-q">${step.ask.q}</div>
        <div class="guide-opts">${step.ask.options.map(
          (o) => html`<button class=${answered === o ? "on" : ""} onClick=${() => { protoAnswer(step.ask.key, o); next(); }}>${o}</button>`,
        )}</div>`}
      <div class="guide-nav">
        ${i > 0 && html`<button disabled=${busy} onClick=${() => protoRunStep(i - 1)}>back</button>`}
        ${step.setup && html`<button disabled=${busy} onClick=${() => protoRunStep(i)}>${ready ? "replay" : "set up"}</button>`}
        ${i + 1 < GUIDE.length && html`<button class="primary-ish" disabled=${busy} onClick=${next}>${i === 0 ? "start" : step.ask ? "skip" : "next"}</button>`}
      </div>
    </div>`;
}
// ===== end PROTOTYPE =====

// Render assistant markdown the way the native terminal does: real paragraphs, list
// spacing, and soft line breaks (`breaks: true` turns single newlines into <br>).
// marked has no sanitizer, so neutralize raw HTML by escaping any html token (code
// blocks are escaped correctly by marked itself), then defang javascript: links.
// Safe enough for this trusted, tailnet-only single-user bridge.
const escapeHtml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const marked = new Marked({ gfm: true, breaks: true });
marked.use({
  renderer: { html: (token) => escapeHtml(typeof token === "string" ? token : token.text) },
});
// Cache rendered HTML by source text. Transcript turns are immutable history, so with
// the full (unsliced) conversation rendered, this keeps SSE re-renders cheap — only
// genuinely new turns run through marked.
const mdCache = new Map();
function md(text) {
  let out = mdCache.get(text);
  if (out === undefined) {
    out = marked.parse(text).replace(/href="javascript:[^"]*"/gi, 'href="#"');
    mdCache.set(text, out);
  }
  return out;
}

const authed = signal(false);
const sessions = signal([]);
const selectedId = signal(null);
const transcript = signal(null);
const error = signal("");
const showHistory = signal(false); // History screen (the windowless archive) open
const history = signal(null); // /history payload {rows, before, repos} | null = loading
const historyQuery = signal(""); // search box text (debounced into refreshHistory)
const historyRepo = signal(""); // active repo chip ("" = all)
const historyMore = signal(false); // a page-append fetch is in flight
const historySession = signal(null); // session-shaped stand-in for a History row absent from sessions.value (>24h)
const flash = signal(""); // transient FAILURE feedback in the detail view (successes stay silent)
const flashKind = signal(""); // "" = error styling; "notice" = neutral (restore-on-interrupt)
const flashUndo = signal(null); // () => void — an Undo on the current notice (Clear draft)
const copied = signal(false); // transient "✓ copied" pill (clipboard success needs visible feedback)
// Optimistic user bubbles awaiting transcript catch-up: { text, after, queued?, deliveredAt? }.
// `after` is the held thread's newest turn time at tap (`newestTurnAt`, shared/sync.js) — only
// a user turn stamped after it retires the bubble. `queued`: the bridge saw Claude queue it —
// needed because a message queued during a compaction never reaches `queuedPending` (its
// enqueue record carries no text). `deliveredAt` marks a `!cmd` or `/command` the bridge
// typed: Claude Code writes those to the transcript only once they FINISH (a /compact takes
// over a minute), so the bubble reads as sent — a `!cmd` with its running time, a /command
// plain — never "sending…". An unqueued /compact renders as the live CompactingRow instead.
const pendingSends = signal([]);
// `!cmd` commands sent from here (without the "!"): Claude Code writes a queued one to the
// queue without its "!", so this is how its queue entry is told apart from a prompt.
const sentBangs = new Set();
// When each text (`bangKey`) was sent from here — orders queued and optimistic bubbles.
const sendOrder = new Map();
const showNewSession = signal(false); // repo picker for launching a new session
const showShell = signal(false); // shell sheet: run one command on the host, read its output
const shellRuns = signal(null); // scrollback from GET /shell: null = loading, [] = empty
const shellPending = signal(""); // command in flight (one at a time — the bridge refuses a second)
const repos = signal(loadSavedRepos()); // null = loading, [] = loaded; hydrated from the last fetch
const launching = signal(""); // repo name while waiting for a just-launched session to register
// The picker's in-flight or failed launch: { path, error? } — the row it came from shows it.
const pickerLaunch = signal(null);
// A picker launch that finished after the picker was left: { label, repo, sessionId?, error? } —
// Home offers "open" (never yanks you off another screen) or "retry".
const launchNotice = signal(null);
const restoring = signal(false); // true while a /restore request is in flight (blocks the button)
const menuText = signal(null); // long-pressed user message → action sheet (null = closed)
const sessionMenu = signal(null); // long-pressed session ROW → session action sheet (null = closed)
const configSheet = signal(false); // /model, /effort or the session sheet → combined model+effort picker
const notice = signal(""); // transient SUCCESS notice, e.g. Claude's model/effort confirmation line
const loadingAuth = signal(true); // boot-time auth check + initial session load
const attachments = signal([]); // staged in the composer: {kind: "image"|"file", blob, url, name}
const pendingImageSends = signal([]); // optimistic attachment bubbles awaiting transcript catch-up: {text, urls, files, after}
const connected = signal(true); // SSE stream health — false shows a "reconnecting" banner
const showAgents = signal(false); // subagent-list sheet open over the detail
const openSubagent = signal(null); // drilled-in agent {agentId, description, agentType, siblings:[]} | null
const subTranscript = signal(null); // the open subagent's conversation {turns} | null
const diffView = signal(null); // {path} → single-file diff pushed over the detail (null = closed)
const filesView = signal(false); // full changed-files list pushed over the detail
// Clock driving the relative-age labels. Ages used to recompute only when a refetch
// replaced `sessions`, so on a quiet list a row sat at "2m" for an hour. Ticking a
// signal re-renders them on their own; paused while hidden and resynced on resume.
const tick = signal(Date.now());
// The daemon's inbox snapshot is older than 10s (or absent) — sections render from the
// last known state with a banner. Server-computed.
const inboxStale = signal(false);
const dictationAvailable = signal(false); // host has an OpenAI key → a tap on the composer button dictates
const skillPins = signal([]); // config ui.composerSkills (GET /composer, which applies the default)
// Recently-done stays collapsed by default (a day of archives is screen bloat, and the
// section is an archive entry point, not a queue) — tap its header to expand. Not
// persisted: every launch starts collapsed.
const showDone = signal(false);
// A wrapped `{sessions, inboxStale}` payload has been applied this page-life — gates the
// "inbox zero" empty state, so a stale pre-inbox localStorage hydration never shows it.
const inboxAware = signal(false);

// File-editing tools, shared by the rewind-checkpoint calc (canCode) and the edit chips.
// Edit chips gate additionally on an edited path — `file_path` for most, `notebook_path`
// for NotebookEdit.
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** The path a tool_use chip edited, whichever field carries it. */
const editedPath = (input) => input.file_path || input.notebook_path || "";
// A whole-line bracketed user turn (e.g. "[Request interrupted by user for tool use]") is a
// system notice Claude appends on interrupt — not a typed message. It's shown as a dim event
// line, and Claude's /rewind picker never lists it as a checkpoint. Mirrors preview/render.ts (MARKER).
// A files-only send ("[File: …]") is bracketed too, but it's the user's message.
const isSystemMarkerText = (t) => {
  const s = (t || "").trim();
  return /^\[.*\]$/.test(s) && stripAttachmentPrefix(s) === s;
};
const turnMarkerText = (turn) => {
  const c = turn.content || [];
  return c.length === 1 && c[0].type === "text" && isSystemMarkerText(c[0].text) ? c[0].text : null;
};

// A real typed prompt — a `user` turn carrying text or an image (excluding the system marker
// above). Claude records tool results as `user` turns too (content is a lone `tool_result`
// block), but those are NOT checkpoints in the /rewind picker and render as nothing in the
// thread. The rewind `upCount` walk must count ONLY prompt turns, or every tool result /
// interrupt marker inflates the count and the picker cursor overshoots → the server aborts
// with rewind-mismatch.
// `queued` turns (messages consumed from the input queue mid-turn) are excluded too:
// Claude's /rewind picker does not list them, so counting one would shift every earlier
// prompt's upCount by one.
// `bash` turns (`!cmd`, content empty) ARE included: Claude's picker lists them (verified
// live — `! echo … · No code changes`), the deliberate opposite of slash-command turns.
// `teammate` turns (teams mailbox deliveries, content empty) are included too: they are
// real user-role API messages that start turns — before the parser gave them their own
// kind they counted as plain text prompts, and excluding them now would shift every
// earlier prompt's upCount. (The server-side lastPromptAt boundary DOES exclude them —
// "since your last typed prompt" means the human.)
const isPromptTurn = (turn) =>
  turn.role === "user" &&
  !turn.queued &&
  !turnMarkerText(turn) &&
  (!!turn.bash ||
    !!turn.teammate ||
    (turn.content || []).some((b) => b.type === "text" || b.type === "image"));

// Ordered turn indices that are actual /rewind CHECKPOINTS. A typed prompt only becomes a
// checkpoint once it starts producing output — i.e. an assistant turn follows it before the
// next prompt — or when the next turn is itself a prompt. A prompt interrupted before its first token (double-tap Stop right after
// sending) creates NO checkpoint and is absent from Claude's picker, so counting it would
// shift every earlier prompt's upCount by one → the picker cursor lands wrong → the server
// aborts with rewind-mismatch. Verified against claude 2.1.x's picker. Non-prompt user turns
// (tool_result, interrupt markers) sit between and are simply skipped, not treated as prompts.
function promptCheckpointIndices(turns) {
  const out = [];
  for (let i = 0; i < turns.length; i++) {
    if (!isPromptTurn(turns[i])) continue;
    let started = false;
    for (let j = i + 1; j < turns.length; j++) {
      // A prompt directly followed by another was sent with it (several queued messages
      // auto-submitted together, a `!cmd` before a prompt) and is listed; one with only
      // an interrupt marker before the next prompt is not.
      if (isPromptTurn(turns[j])) {
        started = j === i + 1;
        break;
      }
      if (turns[j].role === "assistant") {
        started = true;
        break;
      }
    }
    if (started) out.push(i);
  }
  return out;
}

// Map each checkpoint's turn index → its upCount (Up-presses from "(current)": the newest
// checkpoint is 1, counting back). Non-checkpoint turns are absent (→ upCount 0, no rewind).
function upCountByIndex(turns) {
  const idx = promptCheckpointIndices(turns);
  const map = new Map();
  idx.forEach((turnIndex, pos) => map.set(turnIndex, idx.length - pos));
  return map;
}
// Optimistic rewind view: {keepTurns, rev} while a rewind is committed on-pane but not yet
// written to the JSONL (Claude's /rewind is an in-memory checkpoint until the next send, so
// the transcript still returns the abandoned branch). We truncate the displayed thread to
// `keepTurns` and hold it until the file's `rev` changes (the resend's append). null = off.
const rewindFloor = signal(null);
// One-shot composer autofill: {text, sessionId}. Set on a successful rewind to drop the
// rewound message back into the box (TUI parity); the Composer consumes and clears it.
// `keepDraft: true` makes the fill yield to text already in the box instead of clobbering it.
const composerPrefill = signal(null);
// Restore-on-interrupt: interrupting right after a send makes Claude Code hand the prompt
// back to its own input box — the turn drops off the active branch, so the phone's thread
// loses the message and the composer is empty, with the text stranded in the Mac pane.
// After a Stop fires we watch the refetched transcript: if the last-sent text is no longer
// a user turn (and not queued), it returns to the composer, mirroring the TUI. If it's
// still in the thread (a mid-turn interrupt), the intent expires silently.
const lastSentText = new Map(); // sid → {text, after, queued}; read only inside event handlers, not reactive
const interruptRestore = signal(null); // {sessionId, text, after, settleAt, until, seen?} | null
// Interrupted prompts hidden from the thread once their text was restored to the composer:
// [{sessionId, index, text, at}]. Claude Code never deletes the turn from the JSONL — the
// revert only materializes as branch abandonment at the NEXT send, and sometimes not even
// then — so without this the thread keeps showing the very message the user is re-editing.
// Entries are index+text+timestamp guarded at render: if that index no longer holds the
// exact reverted record, the entry is inert (never hides an unrelated turn). The timestamp
// is what separates an unchanged resend — same parent, so same index and text — from the
// reverted prompt it replaces. This covers ONLY the reverted bare-leaf shape (prompt
// dangling at the tip, no interrupt marker) — indistinguishable from a just-sent message
// by structure alone, so it needs this moment-of-interrupt knowledge. It self-heals: the
// next send forks the branch and the turn drops out server-side. Marker-shaped interrupts
// are never hidden — the Mac TUI keeps those messages in the conversation, and portkey
// mirrors the TUI.
const hiddenInterrupts = signal([]);
// Optimistic "Chat about this": holds the sessionId whose open question we just declined,
// so the dock flips to the composer instantly (before the hook's deny resolves and the
// transcript poll drops openQuestions). Cleared on reconcile (poll shows no question), on
// failure, or by the post-settle verify timer in QuestionCard. null = off.
const clarifying = signal(null);
// Optimistic approve: the sessionId whose blocking APPROVAL card was just decided.
// Hides the card the instant the choice is tapped — before the POST round-trip and the
// transcript catch-up — mirroring `clarifying`. Cleared on reconcile (the refetched
// transcript no longer carries the card), on failure, or by a safety timeout. null = off.
const deciding = signal(null);
// Optimistic ANSWER for a question specifically: {id, toolUseId} of the question card
// that was just tapped. Separate from `deciding` (which stays sessionId-shaped for
// approvals) because a question needs identity: the card only stays hidden while the
// SAME question is open — a different toolUseId in the payload means a new question
// arrived and its card must show. Cleared on reconcile, on failure, or by the
// post-settle verify timer in QuestionCard. null = off.
const decidingQuestion = signal(null);
// Optimistic dialog answer: {id, sig} of the dialog card just tapped. Pinned to the
// dialog's content like decidingQuestion to its toolUseId: a pick in one dialog can open
// the next at once (a /model pick → the switch confirm), whose card must show. null = off.
const decidingDialog = signal(null);
const dialogSig = (d) => d.text.join("\n") + "\n" + d.options.join("\n");

let es = null;

// Last-fetched payloads per session, so re-opening a session paints instantly
// (stale-while-revalidate — the mount fetch replaces them). Bounded so a long day of
// hopping between sessions doesn't grow memory unchecked.
function boundedSet(map, key, value, max = 20) {
  map.delete(key); // re-insert → newest position
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}
const transcriptCache = new Map(); // sessionId → last /transcript payload (open() paints it)
// Whether the open thread has been confirmed current since it was opened or the app
// foregrounded — until then it may be a cached copy, shown with a "syncing…" label.
const transcriptFresh = signal(false);

// Transcript images load last: an image block renders as a skeleton until the open thread
// holds its full (not tail-sliced) transcript and no API request has been in flight for
// IMG_QUIET_MS (opening a session chains requests), then loads newest-first, two at a time.
// A failed load falls back to the "🖼 image" chip.
const IMG_QUIET_MS = 400;
let imgTimer = 0;
const imgWaiting = []; // start callbacks in mount order — newest last
let imgActive = 0;
const imgLoaded = new Set(); // srcs that loaded once: a re-mount shows them at once (HTTP cache)
function pumpImages() {
  const t = transcript.value;
  if (!transcriptFresh.value || !t || t.partial || apiInFlight > 0 || !imgWaiting.length) return;
  const wait = apiSettledAt + IMG_QUIET_MS - Date.now();
  if (wait > 0) {
    clearTimeout(imgTimer);
    imgTimer = setTimeout(pumpImages, wait);
    return;
  }
  while (imgActive < 2 && imgWaiting.length) {
    imgActive++;
    imgWaiting.pop()();
  }
}
effect(pumpImages); // re-check when the transcript lands or turns fresh
const lightbox = signal(null); // src of the image shown full-screen, or null

const changesDataCache = new Map(); // sessionId → last /changes payload (ChangesCard/FilesView)
const prDataCache = new Map(); // sessionId → last /pr payload (usePullRequest)
function cacheTranscript(id, data) {
  if (data && data.partial) return; // a tail slice must never become a later open's instant paint
  boundedSet(transcriptCache, id, data);
}

// Retirement key for a sent text: a `!cmd` send normalizes to "!" + the trimmed command,
// because the transcript's folded bash turn carries the command trimmed — a "! cmd"
// sent outside bash mode (e.g. pasted mid-draft) must still match it.
function bangKey(text) {
  const s = String(text || "").trim();
  return s.startsWith("!") ? "!" + s.slice(1).trim() : s;
}

// A slash command's inline rendering — mono name, plain args — shared by executed command
// turns and the queued/optimistic bubbles of a command that hasn't run yet.
function commandBody(command) {
  const s = command.trim();
  const sp = s.search(/\s/);
  const name = sp === -1 ? s : s.slice(0, sp);
  const args = sp === -1 ? "" : s.slice(sp + 1).trim();
  return html`<span class="cmdname">${name}</span>${args && ` ${args}`}`;
}
// Whether not-yet-run text is a slash command ("/tmp/x is broken" is a prompt, not one).
const isSlashCommand = (text) => /^\/[\w:.-]+(\s|$)/.test(String(text || "").trim());

// Whether a send stamped `after` (newestTurnAt at tap) has landed in `landed`
// (landedSends of the thread). The transcript lags the pane by a few seconds.
const sendLanded = (landed, key, after) => (landed.get(key) ?? -Infinity) > after;

// --- data ---------------------------------------------------------------

// --- optimistic status overlays (versioned state push) -----------------------
// A verb whose effect the server hasn't observed yet gets a client-side status
// overlay instead of trusting the next payload: send/approve/answer → `running`,
// interrupt → `ready`. Overlays are applied over every incoming sessions payload
// (never by mutating a payload in place), so a snapshot computed BEFORE the verb
// landed can't clobber them backwards; they retire on confirmation or expiry
// (`overlayResolved` in shared/sync.js), never on contradiction.
const statusOverlays = new Map(); // sid → {status: "running"|"ready", until}
let rawSessions = null; // the last server-truth list, before overlays

function overlaidSessions() {
  const base = rawSessions || [];
  if (statusOverlays.size === 0) return base;
  const now = Date.now();
  return base.map((s) => {
    const o = statusOverlays.get(s.id);
    if (!o) return s;
    if (overlayResolved(o, s.status, now)) {
      statusOverlays.delete(s.id);
      return s;
    }
    return { ...s, status: o.status };
  });
}

function setStatusOverlay(sid, status, ms = 10000) {
  statusOverlays.set(sid, { status, until: Date.now() + ms });
  sessions.value = overlaidSessions();
  // Re-derive at expiry so the true status resurfaces even with no new payload.
  setTimeout(() => {
    if (statusOverlays.has(sid)) sessions.value = overlaidSessions();
  }, ms + 100);
}

function clearStatusOverlay(sid) {
  if (statusOverlays.delete(sid)) sessions.value = overlaidSessions();
}

// Order list responses by request sequence, same as the transcript path: concurrent
// refreshes (SSE pushes + fallback GETs) can resolve out of order, and a slow stale
// response landing last would overwrite a fresher list until the next push.
let listReqSeq = 0;
let listAppliedSeq = 0;
// The server's `computedAt` on the last applied sessions push — when the payload
// itself was old at push time (server served a stale cache), the list shows a
// non-blocking "syncing" band instead of silently presenting old state as current.
const listStale = signal(false);

// Apply one /sessions payload (from a stream push or a fallback GET) to the app's
// state. Returns false on a malformed payload (never poison the render with it).
function applySessions(data) {
  // Payload is `{sessions, inboxStale}`; a bare array (older server) still parses.
  const list = Array.isArray(data) ? data : data && Array.isArray(data.sessions) ? data.sessions : null;
  if (!list) return false;
  rawSessions = list;
  // Prune overlays whose session left the list entirely (killed/archived mid-action) —
  // overlaidSessions only retires entries it visits, so these would otherwise linger.
  for (const id of statusOverlays.keys()) {
    if (!list.some((s) => s.id === id)) statusOverlays.delete(id);
  }
  sessions.value = overlaidSessions();
  endWait("boot");
  if (!selectedId.value) endWait("resume");
  inboxStale.value = !Array.isArray(data) && !!data.inboxStale;
  if (!Array.isArray(data)) inboxAware.value = true;
  followClearedSession(); // /clear or /compact on the open session → follow to its successor
  // Re-arm the read clear for the open session on every payload (idempotent while a
  // timer is pending): the one hook both stream pushes and GET fallbacks pass through,
  // so a session that turns unread while its detail is showing — or whose row was
  // stale at open() — still gets its ⚡ consumed.
  if (selectedId.value) markRead(selectedId.value);
  authed.value = true;
  if (error.value === NO_RESPONSE) error.value = ""; // recovered — drop the banner
  // Persist for the next cold open (iOS evicts the page constantly): boot hydrates
  // from this so reopening paints the list instantly instead of a spinner.
  try {
    localStorage.setItem("claude0-sessions", JSON.stringify(list));
    protoListSince = 0; // PROTOTYPE
    protoListAt = Date.now();
    localStorage.setItem("claude0-sessions-at", String(protoListAt));
  } catch {
    /* private mode / quota — persistence is best-effort */
  }
  return true;
}

async function refreshSessions() {
  const seq = ++listReqSeq;
  try {
    const r = await fetch("/sessions");
    if (r.status === 403) {
      // request-guard.ts refused this page (wrong host, or not the tailnet owner)
      error.value = `bridge refused this page (${(await r.json().catch(() => ({}))).reason ?? "forbidden"})`;
      return (authed.value = false);
    }
    if (!r.ok) return;
    const data = await r.json();
    if (seq < listAppliedSeq) return; // a newer response already applied — never regress
    if (!applySessions(data)) return;
    listAppliedSeq = seq;
    listStale.value = false; // a direct GET is fresh-enough by construction (bounded staleness)
  } catch {
    error.value = NO_RESPONSE;
  }
}

// Volatile transcript fields — everything that can change while the JSONL doesn't (hook
// events, pane scrape, per-agent files, runner liveness, workflow run dirs). On an
// `unchanged` response these are replaced wholesale from the fresh payload; the
// file-derived bulk (turns, usage, lastPromptAt, rev) is kept from the copy we already hold.
const VOLATILE_FIELDS = [
  "approval",
  "dialog",
  "pendingTool",
  "openQuestion",
  "openQuestions",
  "subagents",
  "pendingScripts",
  "statusline",
  "macDraft",
  "mode",
  "model",
  "effort",
  "compacting",
  "compactingSince",
];

// Responses can arrive out of order: refreshTranscript runs concurrently (SSE bursts,
// polls, post-action refreshes) and a slow full response can land after — and would
// silently overwrite — a fresher one. That overwrite is terminal once a turn ends (no
// further hook event fires for the session, so nothing refetches), so order responses
// by request sequence and never apply one older than the last applied.
let txReqSeq = 0;
let txAppliedSeq = 0;

async function refreshTranscript() {
  const id = selectedId.value;
  if (!id) return;
  const seq = ++txReqSeq;
  // Offer the held transcript revision so an unchanged transcript comes back as a tiny
  // volatile-fields-only response instead of the full turn list.
  const heldRev = transcript.value && transcript.value.rev;
  const q = heldRev ? `?rev=${encodeURIComponent(heldRev)}` : "";
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript${q}`);
    if (!r.ok) return;
    let data = await r.json();
    if (id !== selectedId.value) return; // session switched mid-flight — drop stale response
    if (data.unchanged) {
      const held = transcript.value;
      if (!held || held.rev !== data.rev) return; // held copy moved on — next poll refetches full
      const merged = { ...held };
      for (const k of VOLATILE_FIELDS) {
        if (k in data) merged[k] = data[k];
        else delete merged[k]; // omitted volatile field = cleared (e.g. question resolved)
      }
      data = merged;
    }
    if (seq < txAppliedSeq) return; // a newer response already applied — never regress
    txAppliedSeq = seq;
    applyTranscript(id, data);
  } catch {
    /* keep last-known */
  }
}

// Tail-first paint for a session we hold no copy of: a tiny `?tail=` GET renders the
// newest turns near-instantly while the full branch (subscribe snapshot / fallback GET,
// both racing behind it) fills the thread in. The response is marked `partial` and
// carries no `rev`, so it can never satisfy the rev short-circuit or be cached; the
// seq guard keeps it from overwriting a full copy that landed first, and the
// stale-session check keeps it from painting into a different session after a switch.
const TAIL_TURNS = 40;
async function fetchTailPaint(id) {
  const seq = ++txReqSeq;
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript?tail=${TAIL_TURNS}`);
    if (!r.ok) return;
    const data = await r.json();
    if (id !== selectedId.value) return; // session switched mid-flight — drop stale response
    if (seq < txAppliedSeq) return; // a full copy already landed — never regress to a partial
    txAppliedSeq = seq;
    applyTranscript(id, data);
  } catch {
    /* the racing full fetch covers it */
  }
}

// Apply one complete transcript payload (from a fallback GET or a stream push) and
// reconcile every optimistic transient against it. The payload is always the full
// active conversation branch — replace, never merge (a rewind can shrink it).
function applyTranscript(id, data) {
  transcript.value = data;
  transcriptFresh.value = true;
  if (id === selectedId.value) {
    protoTxSince = 0; // PROTOTYPE
    protoTxAt.set(id, Date.now());
    if (data.partial) markWait("open", "paint"); // the tail slice — the thread has something to read
    else {
      endWait("open");
      endWait("resume");
    }
  }
  cacheTranscript(id, data);
  // Retire the optimistic approve/answer flip once the card is actually gone from the
  // refetched transcript (the decision resolved server-side).
  if (deciding.value === id && !(data.approval || data.openQuestions || data.openQuestion)) {
    deciding.value = null;
  }
  // Retire the optimistic answer once ITS question left the payload — either resolved
  // (no question) or replaced (different toolUseId, whose card must show immediately).
  const dd = decidingDialog.value;
  if (dd && dd.id === id && !(data.dialog && dialogSig(data.dialog) === dd.sig)) decidingDialog.value = null;
  const dq = decidingQuestion.value;
  if (dq && dq.id === id) {
    const openId = data.pendingTool && data.pendingTool.toolUseId;
    const sameStillOpen = (data.openQuestions || data.openQuestion) && openId === dq.toolUseId;
    if (!sameStillOpen) decidingQuestion.value = null;
  }
  // Retire the optimistic rewind view once the transcript file actually changed on disk
  // (the resend's append bumps `rev` even for a byte-identical resend) — the real active
  // branch is now the truncated one, so stop overriding it.
  if (rewindFloor.value && data.rev !== rewindFloor.value.rev) rewindFloor.value = null;
  // Retire the optimistic "Chat about this" flip once the declined question is actually
  // gone from the transcript (the deny resolved → PostToolUse cleared openQuestions).
  if (clarifying.value === id && !(data.openQuestions || data.openQuestion)) clarifying.value = null;
  // Resolve a pending restore-on-interrupt — mirroring the Mac TUI exactly (verified by
  // driving a live claude pane through timed interrupts and reading both the pane and
  // the JSONL). Claude Code REVERTS a prompt (moves the text back into its input box,
  // never draws it) only when nothing of the reply was drawn yet, and that state has one
  // JSONL signature: the prompt is the branch tip, childless — a bare leaf, NO interrupt
  // marker. Every marker means Claude Code KEPT the message in the conversation (with an
  // "Interrupted" line), so portkey keeps it too and restores nothing. The bare leaf
  // stays the served branch tip until the next send forks past it, hence the transient
  // hide; `gone` covers the post-fork state where the turn already fell off the branch.
  const ir = interruptRestore.value;
  if (ir && ir.sessionId === id) {
    const txt = ir.text.trim();
    const turns = transcript.value.turns || [];
    const last = turns[turns.length - 1];
    const reverted =
      last &&
      isPromptTurn(last) &&
      (last.content || []).some((b) => b.type === "text" && (b.text || "").trim() === txt);
    const present =
      sendLanded(landedSends(turns), txt, ir.after) ||
      (transcript.value.queuedPending || []).some((q) => q.trim() === txt);
    if (present) ir.seen = true;
    // A Stop tapped right after Send can beat the prompt into the JSONL; "absent" then
    // means not-yet-written, and resolving it as gone skips the hide and the pane clear
    // the bare leaf gets moments later. Absent counts once it was seen, or after the grace.
    const gone = !present && (ir.seen || Date.now() > ir.settleAt);
    if (reverted || gone) {
      if (reverted) {
        hiddenInterrupts.value = [
          ...hiddenInterrupts.value,
          { sessionId: id, index: turns.length - 1, text: txt, at: last.at },
        ];
        // The revert parked the same text in the Mac pane's input box. Clear it (the
        // text now lives in this composer): a lingering occupied input silently flips
        // every future pre-stream interrupt from revert to keep, and feeds the next
        // send's draft guard a phantom draft. Recoverable at the Mac via C-y.
        fetch(`/sessions/${encodeURIComponent(id)}/clear-input`, { method: "POST" }).catch(() => {});
      }
      composerPrefill.value = { text: ir.text, sessionId: id, keepDraft: true };
      pendingSends.value = pendingSends.value.filter((p) => p.text !== ir.text);
      interruptRestore.value = null;
      // iOS won't raise the keyboard from a programmatic focus this long after the Stop
      // tap, so announce the restore where the user is looking.
      flashNotice("interrupted — message returned to the input box");
    } else if (Date.now() > ir.until) {
      interruptRestore.value = null; // Claude kept the message (marker shape) — mirror it
    }
  }
  // Drop optimistic bubbles that have now materialized as real user turns — or as
  // server-confirmed queue entries (the outlined queued bubble takes over from there).
  if (pendingSends.value.length || pendingImageSends.value.length) {
    const landed = landedSends(transcript.value.turns);
    const queued = new Set(withBangPrefix(transcript.value.queuedPending || [], sentBangs).map((q) => q.trim()));
    const remaining = pendingSends.value.filter(
      (p) => !queued.has(bangKey(p.text)) && !sendLanded(landed, bangKey(p.text), p.after),
    );
    if (remaining.length !== pendingSends.value.length) {
      for (const p of pendingSends.value) if (!remaining.includes(p)) sendWait(p, queued.has(bangKey(p.text)) ? "queued" : "ok");
      pendingSends.value = remaining;
    }
    // Same for optimistic image bubbles, matched on the prefix-stripped caption (an
    // image-only send has caption "" and the transcript text is just "[Image #N]" → "").
    const keep = [];
    for (const e of pendingImageSends.value) {
      if (sendLanded(landed, stripAttachmentPrefix(e.text).trim(), e.after)) e.urls.forEach(URL.revokeObjectURL);
      else keep.push(e);
    }
    if (keep.length !== pendingImageSends.value.length) pendingImageSends.value = keep;
  }
}

// Fetch the open subagent's conversation (same {turns} shape as /transcript, rendered
// through the existing Turn). Drops a stale response if the user switched agent/session
// mid-flight; a 404 (file vanished) flashes "transcript unavailable" without crashing.
async function refreshSubagent() {
  const o = openSubagent.value;
  const id = selectedId.value;
  if (!o || !id) return;
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(o.agentId)}`);
    // Shown inside the drill-in: a flash would sit behind it. A refresh keeps last-known.
    if (!r.ok) {
      if (!subTranscript.value && openSubagent.value?.agentId === o.agentId) subTranscript.value = { turns: [], unavailable: true };
      return;
    }
    const data = await r.json();
    if (openSubagent.value?.agentId !== o.agentId || id !== selectedId.value) return;
    subTranscript.value = data;
  } catch {
    /* keep last-known */
  }
}

// Coalesce refetch bursts: an action's eager refresh and the SSE broadcast it triggers
// land within a few hundred ms, and each fired a full /sessions + /transcript pair. The
// leading call runs immediately; calls inside the window collapse into one trailing run.
// Sites that must await a guaranteed-fresh result (connect, boot) call the raw functions.
function coalesce(fn, ms = 300) {
  let last = 0;
  let timer = null;
  return () => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn();
      }, ms - (now - last));
    }
  };
}
const refreshSessionsSoon = coalesce(refreshSessions);
const refreshTranscriptSoon = coalesce(refreshTranscript);

// Last time the stream demonstrably worked (open, broadcast, or server ping). The
// watchdog below reads it; every EventSource callback stamps it.
let lastStreamActivity = Date.now();
const stampStream = () => (lastStreamActivity = Date.now());
// Last time a stream actually OPENED — the foreground burst's success signal.
// Distinct from lastStreamActivity, which the watchdog also stamps on its own
// rebuild attempts; the burst must only stand down on a real connection.
let lastOpenAt = 0;
// When the stream last stopped working (0 = up): the start of a gap the trace records.
let streamDownAt = 0;

// Tell the bridge which session this device has open (null = none). The server
// answers with a forced transcript snapshot over the stream and keeps pushing
// append/snapshot deltas (JSONL watcher + hook events) until unsubscribed.
// Serialized through a promise chain: the server keeps ONE subscription per
// device, last-request-wins, so two parallel POSTs from a rapid A→B switch
// could land out of order and leave the server pushing A while B is on screen.
let openSubChain = Promise.resolve();
const postSubscription = (sessionId, rev = null) =>
  fetch("/stream/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, rev }),
  }).catch(() => {
    /* the fallback GET path still keeps the thread alive */
  });
function openSubscription(sessionId) {
  openSubChain = openSubChain.then(() => postSubscription(sessionId));
}
// Bring the open thread current, then subscribe declaring the rev now held. The GET is
// the bulk path (gzipped; a tiny `unchanged` when the held copy is current), so the
// subscribe answers with a zero-turn append instead of re-shipping the whole thread
// uncompressed. A step superseded by a later open/back is skipped.
function subscribeFresh(id) {
  openSubChain = openSubChain.then(async () => {
    if (selectedId.value !== id) return;
    await refreshTranscript();
    if (selectedId.value !== id) return;
    await postSubscription(id, (transcript.value && transcript.value.rev) || null);
  });
}

// The stream demonstrably works: open, and heard from within ~1 heartbeat (15s pings).
// While it does, its pushes carry every transcript change, so the fallback GETs around
// a send would only re-download the whole changed thread.
const streamLive = () => !!es && es.readyState === 1 && Date.now() - lastStreamActivity < 20_000;
let lastTranscriptPushAt = 0;

// After a foreground resync, the notification-tap check must run against a FRESH
// list (the pre-background copy predates the push that brought us here). Normally
// the on-connect sessions snapshot satisfies it; a fallback timer covers a
// connect that never delivers one.
let pendingTapCheck = false;

// Fetched on every stream open, not once at boot: a launch whose fetches failed (seen in
// net-trace: both, 80ms after foreground) left the button without its mic and pins until a reload.
function refreshComposerConfig() {
  fetch("/dictation")
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => (dictationAvailable.value = !!(d && d.available)))
    .catch(() => {});
  fetch("/composer")
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => d && Array.isArray(d.skills) && (skillPins.value = d.skills))
    .catch(() => {});
}

function connectStream() {
  if (es) {
    es.close();
    streamDownAt ||= Date.now();
  }
  es = new EventSource(`/stream?device=${encodeURIComponent(DEVICE_ID)}`);
  // On every (re)connect the SERVER pushes fresh snapshots (sessions + the
  // subscribed transcript) — that replaces the old re-fetch-everything dance.
  // The subscription itself must be re-declared: a goodbye/prune may have
  // dropped it while the socket was down.
  es.onopen = () => {
    stampStream();
    lastOpenAt = Date.now();
    if (streamDownAt) traceNet(streamGap({ downAt: streamDownAt, now: lastOpenAt, foregroundAt }));
    streamDownAt = 0;
    connected.value = true;
    if (selectedId.value) subscribeFresh(selectedId.value);
    if (openSubagent.value) refreshSubagent();
    refreshComposerConfig();
  };
  // The server heartbeats a named `ping` every 15s — named events bypass onmessage,
  // so this listener exists only to stamp liveness for the watchdog.
  es.addEventListener("ping", () => {
    stampStream();
    protoDeadAt.value = 0; // PROTOTYPE: a frame arrived → the link works
  });
  // EventSource auto-reconnects; surface the gap so a dropped tailnet/socket isn't silent.
  es.onerror = () => {
    if (!es || es.readyState !== 1) {
      connected.value = false;
      streamDownAt ||= Date.now();
    }
  };
  es.onmessage = (ev) => {
    stampStream();
    protoDeadAt.value = 0; // PROTOTYPE
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "sessions") {
      // A push is by definition the newest state — supersede any in-flight GET.
      listAppliedSeq = ++listReqSeq;
      if (applySessions(msg.payload)) {
        // The payload was already old when pushed (server served a stale cache) →
        // surface it honestly instead of presenting old state as current.
        listStale.value = !!msg.computedAt && Date.now() - msg.computedAt > 30_000;
        if (pendingTapCheck) {
          pendingTapCheck = false;
          followNotificationTap();
        }
      }
      return;
    }
    if (msg.type === "transcript") {
      if (msg.sessionId !== selectedId.value) return; // stale subscription push
      lastTranscriptPushAt = Date.now();
      const r = applyTranscriptEvent(transcript.value, msg);
      if (r.needsFetch) return refreshTranscript(); // append base lost — fall back to a full GET
      txAppliedSeq = ++txReqSeq; // pushes supersede in-flight GETs
      applyTranscript(msg.sessionId, r.data);
      if (openSubagent.value) refreshSubagent();
    }
  };
}

// Zombie-stream watchdog. iOS can kill the socket with no error and no visibility
// change — the EventSource still claims OPEN, so `resync` (foreground-only) never
// runs and the app silently stops hearing broadcasts until a manual remount. The
// server pings every 15s; silence past ~2.5 periods while visible means the stream
// is dead regardless of readyState — rebuild it and refetch what the dead window
// may have dropped. Stamping before the rebuild spaces retries to one per window.
// Hidden is excluded on purpose: sendGoodbye closes the stream deliberately there,
// and resync already rebuilds it on return to foreground.
setInterval(() => {
  if (document.visibilityState !== "visible" || !authed.value) return;
  if (Date.now() - lastStreamActivity < 40_000) return;
  stampStream();
  connectStream();
  refreshSessions();
  if (selectedId.value) refreshTranscript();
}, 10_000);

// --- Web Push (installed-PWA only: iOS allows push solely for home-screen apps) ---
// The bell shows only in the true first-run case (permission not yet asked); once
// granted, a lost/pruned subscription silently self-heals on every launch.
const pushEligible = signal(false);
const IS_STANDALONE =
  (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
  window.navigator.standalone === true;

function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function subscribePush(reg) {
  const { key } = await (await fetch("/push/vapid-key")).json();
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: b64urlToBytes(key),
  });
  const keys = sub.toJSON().keys;
  await fetch("/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      deviceId: DEVICE_ID,
      subscription: { endpoint: sub.endpoint, keys },
    }),
  });
}

// Runs after auth. Registers the SW (also wiring the notification-tap deep link),
// then: permission granted → verify against SERVER truth (`/push/subscribed` — a
// pruned subscription is invisible to pushManager.getSubscription) and resubscribe
// silently; permission never asked → surface the bell; denied → nothing to offer.
async function initPush() {
  if (!IS_STANDALONE || !("Notification" in window) || !("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    // Force an update check every launch. register() alone can leave a months-old
    // worker active on iOS, and a stale push handler is invisible until someone
    // digs into why notifications stopped behaving.
    reg.update().catch(() => {});
    navigator.serviceWorker.addEventListener("message", (e) => {
      const msg = e.data || {};
      if (msg.type === "open-session" && msg.sessionId) open(msg.sessionId);
    });
    if (!reg.pushManager) return;
    if (Notification.permission === "granted") {
      const r = await fetch(`/push/subscribed?device=${encodeURIComponent(DEVICE_ID)}`);
      const { subscribed } = await r.json();
      const local = await reg.pushManager.getSubscription();
      if (!subscribed || !local) await subscribePush(reg);
    } else if (Notification.permission === "default") {
      pushEligible.value = true;
    }
  } catch {
    /* push is best-effort — the app works without it */
  }
}

// Bell tap — the one place that needs a user gesture (iOS requirement).
async function enablePush() {
  try {
    const perm = await Notification.requestPermission();
    pushEligible.value = false;
    if (perm !== "granted") return;
    const reg = await navigator.serviceWorker.ready;
    await subscribePush(reg);
  } catch {
    flashError("✗ push setup failed");
  }
}

async function connect() {
  error.value = "";
  loadingAuth.value = true;
  try {
    refreshRepos(); // History chips rank by Recent before the picker is ever opened
    await refreshSessions();
    if (authed.value) {
      connectStream();
      initPush();
    }
  } catch {
    error.value = NO_RESPONSE;
  } finally {
    loadingAuth.value = false;
  }
}

// Transient FAILURE feedback that auto-hides after 5s. Successes are silent (a "✓ sent"
// toast was just noise); only errors surface, so a silently-failed action isn't invisible.
let flashTimer = null;
function flashError(msg) {
  flashKind.value = "";
  flashUndo.value = null;
  flash.value = msg;
  clearTimeout(flashTimer);
  if (msg) flashTimer = setTimeout(() => (flash.value = ""), 5000);
}

// One exception to "successes are silent": restore-on-interrupt. The message silently
// moving from the thread to the composer is easy to miss (iOS blocks the keyboard raise),
// so it gets a neutral, non-error toast in the same slot above the input box.
function flashNotice(msg, undo = null) {
  flashKind.value = "notice";
  flash.value = msg;
  flashUndo.value = undo;
  clearTimeout(flashTimer);
  if (msg) flashTimer = setTimeout(() => ((flash.value = ""), (flashUndo.value = null)), 5000);
}

// Copy success IS worth a toast (unlike sends): the clipboard is invisible, so silent
// success leaves you unsure it worked. A brief centered "✓ copied" pill, auto-hidden.
let copiedTimer = null;
function flashCopied() {
  copied.value = true;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copied.value = false), 1100);
}

// A longer-lived success notice (vs the 1.1s copied pill) — used to surface Claude's own
// model/effort confirmation line verbatim, including the scope it reports (global vs session).
let noticeTimer = null;
function notify(msg) {
  notice.value = msg;
  clearTimeout(noticeTimer);
  if (msg) noticeTimer = setTimeout(() => (notice.value = ""), 4500);
}

// Rejection reasons worth words over the raw code.
const REASON_TEXT = {
  "no-input-box": "a dialog is open on the terminal",
  "stale-dialog": "the dialog changed — try again",
  "no-dialog": "the dialog is already gone",
  "stash-occupied": "a stashed draft is waiting at the Mac (Ctrl+S) — resolve it there first",
  "dictation-unavailable": "dictation isn't set up on the host",
  "transcribe-failed": "transcription failed — try again",
  "no-audio": "the recording came out empty",
};
const reasonText = (data, status) => REASON_TEXT[data.reason] || data.reason || status;

// Send an action and report ok/failure to the caller — the bridge gates
// answer/decision/message server-side and returns {ok,reason}. Failures flash and return
// false; success is silent and returns the response body (the caller updates the UI
// optimistically).
async function action(path, body, { pushed = false } = {}) {
  try {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: slowTimeout(), // fork/send block server-side until the pane confirms
    });
    let data = {};
    try {
      data = await r.json();
    } catch {}
    if (r.ok && data.ok !== false) {
      // `pushed`: the change lands as a transcript append the live stream pushes.
      if (!(pushed && streamLive())) refreshTranscriptSoon();
      refreshSessionsSoon();
      return data;
    }
    flashError(`✗ ${reasonText(data, r.status)}`);
    return false;
  } catch {
    flashError(`✗ ${NO_RESPONSE}`);
    return false;
  }
}

// Like action(), but always refreshes on success (no `pushed` gate) and returns null on
// failure — for callers reading extra fields (the /config confirmation `line`).
async function actionJson(path, body) {
  try {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: slowTimeout(), // /config waits for Claude's own confirmation line
    });
    let data = {};
    try {
      data = await r.json();
    } catch {}
    if (r.ok && data.ok !== false) {
      refreshTranscriptSoon();
      refreshSessionsSoon();
      return data;
    }
    flashError(`✗ ${reasonText(data, r.status)}`);
    return null;
  } catch {
    flashError(`✗ ${NO_RESPONSE}`);
    return null;
  }
}

// Multipart sibling of action() for image uploads — identical result handling, but lets
// the browser set the multipart boundary (no JSON content-type header).
async function actionForm(path, formData, signal = slowTimeout()) {
  try {
    const r = await fetch(path, { method: "POST", body: formData, signal });
    let data = {};
    try {
      data = await r.json();
    } catch {}
    if (r.ok && data.ok !== false) {
      if (!streamLive()) refreshTranscriptSoon(); // the image send lands as a pushed append
      refreshSessionsSoon();
      return true;
    }
    flashError(`✗ ${reasonText(data, r.status)}`);
    return false;
  } catch {
    flashError(`✗ ${NO_RESPONSE}`);
    return false;
  }
}

// Downscale a picked image in-browser to ≤1568px long edge (Claude's max useful
// resolution) and JPEG-compress it — a 10MB phone photo becomes a few hundred KB. Falls
// back to the original File if the browser can't decode it. `imageOrientation:"from-image"`
// honours EXIF rotation so portrait photos don't arrive sideways.
async function downscale(file, maxEdge = 1568, quality = 0.85) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", quality));
    return blob || file;
  } catch {
    return file;
  }
}

// Drop all staged + in-flight image object URLs (free memory) when leaving a session.
function clearAttachments() {
  for (const a of attachments.value) URL.revokeObjectURL(a.url);
  for (const e of pendingImageSends.value) e.urls.forEach(URL.revokeObjectURL);
  attachments.value = [];
  pendingImageSends.value = [];
}

function open(id) {
  if (launchNotice.value?.sessionId === id) launchNotice.value = null;
  // Leaving a session before its read-grace elapsed: that glance doesn't count as read.
  if (selectedId.value && selectedId.value !== id) cancelReadTimer(selectedId.value);
  selectedId.value = id;
  // Paint the last-fetched copy instantly (stale-while-revalidate) instead of blanking
  // to "loading…"; the refetch below replaces it. First-ever open still shows loading.
  endWait("resume", "left");
  startWait("open", { cached: transcriptCache.has(id) });
  transcript.value = transcriptCache.get(id) ?? null;
  flash.value = ""; // drop any stale error from the previously-open session
  for (const p of pendingSends.value) sendWait(p, "left");
  pendingSends.value = [];
  rewindFloor.value = null; // never carry an optimistic rewind across sessions
  composerPrefill.value = null;
  closeAgents(); // drop any agent list/drill-in from the previously-open session
  diffView.value = null; // drop any diff / changed-files view from the previous session
  filesView.value = false;
  clearAttachments();
  transcriptFresh.value = false;
  protoTxSince = Date.now(); // PROTOTYPE
  // No cached copy → the screen would sit on "loading…" until a full payload crosses
  // the link. Race a tiny tail slice ahead of it for the first paint (fired before the
  // full fetch so its lower seq can never clobber the full copy).
  if (!transcript.value) fetchTailPaint(id);
  subscribeFresh(id);
  markRead(id);
}

// Auto-follow /clear and /compact: both retire the open session's id and mint a NEW one on
// the SAME tmux pane, so the phone would otherwise strand on the now-archived old id (empty,
// restore-only). We track the open session's pane while it's live; when it flips to archived
// (or drops from the active list) and a DIFFERENT live session now holds that pane, that's
// the successor — open it. A real kill leaves the pane empty (no successor), so the restore
// bar still shows. Called after every sessions refresh; stateless beyond the remembered pane.
let openSessionPane = null; // { id, paneId } of the currently-open session while it was live
function followClearedSession() {
  const id = selectedId.value;
  if (!id) {
    openSessionPane = null;
    return;
  }
  const cur = sessions.value.find((s) => s.id === id);
  if (cur && cur.paneId && cur.status !== "archived") {
    openSessionPane = { id, paneId: cur.paneId }; // still live — remember its pane
    return;
  }
  // The open session is archived/gone. Follow to a live session on the same pane, if any.
  if (!openSessionPane || openSessionPane.id !== id) return;
  const succ = sessions.value.find(
    (s) => s.paneId === openSessionPane.paneId && s.id !== id && s.status !== "archived",
  );
  if (succ) open(succ.id);
}

// Drill into one subagent: stash the row (+ siblings, for the footer prev/next nav),
// close the list sheet, then fetch its conversation.
function openAgent(agent, siblings) {
  openSubagent.value = {
    agentId: agent.agentId,
    description: agent.description,
    agentType: agent.agentType,
    siblings,
  };
  showAgents.value = false;
  subTranscript.value = null;
  refreshSubagent();
}

// Clear the agent list sheet + any open drill-in (back to the session detail).
function closeAgents() {
  showAgents.value = false;
  openSubagent.value = null;
  subTranscript.value = null;
}

// Back chevron from a drill-in → return to the session detail (the list sheet is already
// dismissed once you've drilled in).
function closeSubagent() {
  openSubagent.value = null;
  subTranscript.value = null;
  // Back on the detail: hand focus to the pill the drill-in was reached from.
  const pill = document.querySelector(".agentspill");
  if (pill) pill.focus();
}

// Reading a session clears its unread glow — but only after a 3s grace period, never
// instantly. The delay closes a race: the monitor sets ⚡ once, on the running→ready
// transition, so if Claude finishes right as you open (or glance and leave), an
// immediate read would clobber that fresh ⚡ before it reaches the phone and you'd miss
// the completion. We clear only if the session is still unread with the SAME last-turn
// timestamp we saw at arm time — a turn completing within the window advances it, so
// its ⚡ survives (`activityAt`, not `modified`: the transcript mtime moves on
// bookkeeping writes with no conversation behind them, which would abort real clears).
// Arming is idempotent: a pending timer is never reset, so the steady refresh stream
// can't starve the clear. Every applied payload re-arms for the open session, which
// (1) catches a session that turns unread while its detail is already showing and
// (2) retries a clear the bridge dropped (transient pane-resolution failure). Timers
// are cancelled on selection change and on page hide — a clear fires only while that
// session's detail is open and the page visible. Clears locally + on the bridge
// (which writes needsAttention:false to state.json so the Mac's ⚡ clears too).
const readTimers = new Map();
function cancelReadTimer(id) {
  const t = readTimers.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    readTimers.delete(id);
  }
}
function markRead(id) {
  const s = sessions.value.find((x) => x.id === id);
  if (!s || !s.unread || readTimers.has(id)) return;
  const seen = activityAt(s);
  readTimers.set(
    id,
    setTimeout(() => {
      readTimers.delete(id);
      const cur = sessions.value.find((x) => x.id === id);
      if (!cur || !cur.unread) return;
      if (activityAt(cur) !== seen) {
        // A fresh turn arrived mid-grace: keep its ⚡, but restart the grace if the
        // user is still looking at this session — the stream may stay quiet after the
        // turn's own payloads, so waiting for the next one could strand the clear.
        if (selectedId.value === id && document.visibilityState === "visible") markRead(id);
        return;
      }
      // Clear in the raw list too — overlays re-derive from it, and a re-derive from a
      // copy still flagged unread would resurrect the glow until the server's own clear.
      if (rawSessions) rawSessions = rawSessions.map((x) => (x.id === id ? { ...x, unread: false } : x));
      sessions.value = sessions.value.map((x) => (x.id === id ? { ...x, unread: false } : x));
      fetch(`/sessions/${encodeURIComponent(id)}/read`, { method: "POST" }).catch(() => {});
    }, 3000),
  );
}

function back() {
  protoTxSince = 0; // PROTOTYPE
  endWait("open", "left");
  endWait("resume", "left");
  if (selectedId.value) cancelReadTimer(selectedId.value); // backing out within the grace keeps the ⚡
  openSubscription(null); // tear down the transcript push + its server-side watcher
  selectedId.value = null;
  transcript.value = null;
  historySession.value = null; // the stand-in belongs to the closed detail only
  for (const p of pendingSends.value) sendWait(p, "left");
  pendingSends.value = [];
  rewindFloor.value = null;
  composerPrefill.value = null;
  closeAgents();
  clearAttachments();
}

// --- history (the windowless archive: browse by day, search everything) ---
// Fetch-on-open by design (no SSE): an archive doesn't change while you look at it,
// and the actions that DO change it (archive/restore) already refetch.
let historySeq = 0; // supersede stale responses while typing
async function refreshHistory(opts = {}) {
  const seq = ++historySeq;
  const params = new URLSearchParams();
  const q = historyQuery.value.trim();
  if (q) params.set("q", q);
  if (historyRepo.value) params.set("repo", historyRepo.value);
  if (opts.before) params.set("before", String(opts.before));
  try {
    const r = await fetch(`/history?${params}`, { signal: slowTimeout() });
    if (!r.ok) return;
    const data = await r.json();
    if (seq !== historySeq) return; // a newer query/page fetch superseded this one
    history.value = opts.before && history.value ? { ...data, rows: [...history.value.rows, ...data.rows] } : data;
  } catch {
    /* keep whatever page we already show; the offline banner covers connectivity */
  }
}

let historyDebounce;
function setHistoryQuery(q) {
  historyQuery.value = q;
  clearTimeout(historyDebounce);
  historyDebounce = setTimeout(() => refreshHistory(), 250);
}

function setHistoryRepo(repo) {
  historyRepo.value = repo;
  refreshHistory();
}

function openHistory() {
  showHistory.value = true;
  history.value = null;
  historyQuery.value = "";
  historyRepo.value = "";
  refreshHistory();
}

// Tap a History row. Live rows just open their session. Archived rows may be older
// than discovery's 24h sweep and thus absent from sessions.value — stash a
// session-shaped stand-in so Detail can render the header + restore bar; the
// transcript itself is fetched by id and needs no discovery entry.
function openHistoryRow(row) {
  historySession.value = row.isActive
    ? null
    : {
        id: row.id,
        repo: row.repo,
        branch: row.branch,
        name: row.name,
        label: listTitle(row),
        status: "archived",
        restorable: row.restorable,
        summary: row.summary,
        modified: row.modified,
        lastTurn: row.modified,
      };
  open(row.id);
}

// --- new session (repo picker → launch claude in a new tmux window) ---
// The phone→VM link can stall a request for seconds while the bridge answers in ~1ms, so
// the picker paints the last-fetched list immediately and revalidates behind it; a failed
// refresh keeps the held list rather than blanking it.
function loadSavedRepos() {
  try {
    const saved = JSON.parse(localStorage.getItem("claude0-repos") || "null");
    return Array.isArray(saved) ? saved : null;
  } catch {
    return null;
  }
}
function openNewSession() {
  if (pickerLaunch.value?.error) pickerLaunch.value = null; // a pending launch survives a reopen
  showNewSession.value = true;
  refreshRepos();
}
async function refreshRepos() {
  try {
    const r = await fetch("/repos");
    if (!r.ok) throw new Error(String(r.status));
    const list = await r.json();
    repos.value = list;
    try {
      localStorage.setItem("claude0-repos", JSON.stringify(list));
    } catch {
      /* private mode / quota — persistence is best-effort */
    }
  } catch {
    if (repos.value === null) repos.value = [];
  }
}
async function launchSession(repo) {
  // The /sessions/new request blocks until claude boots and its SessionStart hook
  // registers the new session id (~1-4s). The picker stays up meanwhile with the tapped
  // row pending (and every row locked, so a second tap can't launch twice), then opens
  // exactly that session — the id is minted here, so even a launch whose response was
  // lost to the network is found in the list by id. A failure stays on the row, where a
  // second tap retries.
  if (pickerLaunch.value && !pickerLaunch.value.error) return;
  error.value = "";
  launchNotice.value = null;
  pickerLaunch.value = { path: repo.path, label: launchLabel(repo) };
  const sessionId = crypto.randomUUID();
  try {
    const r = await fetch("/sessions/new", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: repo.path, name: repo.name, sessionId }),
      signal: slowTimeout(), // blocks until the new pane's prompt is live
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) return launchFailed(repo, `launch failed: ${data.reason || r.status}`);
    await refreshSessions();
  } catch {
    // The response was lost, not necessarily the launch: the bridge may have opened the
    // pane before the network dropped.
    await refreshSessions();
    if (!sessions.value.some((s) => s.id === sessionId)) {
      return launchFailed(repo, `${NO_RESPONSE} — it may still have launched; check Home before retrying`);
    }
  }
  pickerLaunch.value = null;
  if (showNewSession.value) {
    showNewSession.value = false;
    open(sessionId);
  } else {
    launchNotice.value = { label: launchLabel(repo), repo, sessionId };
  }
}
// The picker shows a failure on its row; if the picker was left meanwhile, Home shows it.
function launchFailed(repo, reason) {
  pickerLaunch.value = { path: repo.path, label: launchLabel(repo), error: reason };
  if (!showNewSession.value) launchNotice.value = { label: launchLabel(repo), repo, error: reason };
}
function launchLabel(repo) {
  return repo.isWorktree ? `${repo.name} ${repo.branch === "detached" ? repo.path.split("/").pop() : repo.branch}` : repo.name;
}
// Resume an archived session from the phone. The request BLOCKS until Claude's prompt is live
// (~7-12s), so show a "Restoring…" state meanwhile; on success the session is now live
// (non-archived) and refreshSessions() flips the dock to the composer. Failures stay archived
// so the button remains for retry — the reason is surfaced via `flash` in the restore row.
async function restoreSession() {
  const id = selectedId.value;
  if (!id || restoring.value) return;
  restoring.value = true;
  flash.value = "";
  try {
    // Blocks until Claude's prompt is live (~7-12s) — needs the slow tier.
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/restore`, { method: "POST", signal: slowTimeout() });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok !== false) {
      await refreshSessions();
      if (id === selectedId.value) await refreshTranscript();
    } else {
      flash.value = `restore failed: ${data.reason || r.status}`;
    }
  } catch {
    flash.value = NO_RESPONSE;
  } finally {
    restoring.value = false;
  }
}

// Copy that works on iPhone across origins. On a secure origin (HTTPS) the native Clipboard
// API actually writes; over plain http navigator.clipboard is undefined, so we fall back to
// an execCommand path (see legacyCopy). iOS only honors the clipboard at all over HTTPS.
async function copyText(text) {
  // Not a full trim: a code block's first-line indent is content (YAML, Python).
  text = (text || "").replace(/^\n+/, "").trimEnd();
  if (!text) return false;
  let ok = false;
  // Prefer the native Clipboard API on a secure origin (HTTPS) — it actually writes. iOS
  // `execCommand` returns true even when it no-ops, so it can't be trusted as the primary.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(text); // non-secure origins / older browsers (http desktop)
  if (ok) flashCopied();
  else flashError("✗ copy failed");
  return ok;
}

// Copy from an action sheet: copy, then dismiss the sheet.
async function copyMessage(text) {
  await copyText(text);
  menuText.value = null;
}

// execCommand("copy") via an off-screen field — the only path on a non-secure origin
// (plain http over Tailscale), where navigator.clipboard is undefined. The iOS recipe
// (per clipboard.js): a `readonly` textarea (so no keyboard pops up), positioned off-screen
// rather than hidden via opacity:0 (iOS won't copy from a zero-opacity element), selected
// with BOTH a Range over the node AND setSelectionRange. 16px font avoids an iOS zoom jump.
function legacyCopy(text) {
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.cssText = `position:absolute;left:-9999px;top:${window.scrollY || 0}px;font-size:16px;`;
    document.body.appendChild(el);
    const prior = document.getSelection().rangeCount > 0 ? document.getSelection().getRangeAt(0) : null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    if (prior) {
      sel.removeAllRanges();
      sel.addRange(prior); // restore whatever the user had selected
    }
    return ok;
  } catch {
    return false;
  }
}

// Long-press detection for message actions. A single shared timer (only one press at a
// time); a move or release before the threshold cancels it, so it never fights swipes.
// The menu payload carries the message text + its rewind target (upCount = Up-presses from
// "(current)" in Claude's /rewind picker; 0 = not a checkpoint, so no rewind — see
// upCountByIndex). canCode gates the code-restore option.
let lpTimer = null;
const lpStart = (text, upCount, canCode) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, upCount, canCode }), 450);
};
const lpCancel = () => clearTimeout(lpTimer);

// Optimistic/queued user bubbles (not yet in the transcript, so no rewind target): a
// copy-only sheet. This is the recovery path when a send silently never lands — without
// it the text exists nowhere the user can reach.
const lpStartCopyOnly = (text) => () => {
  clearTimeout(lpTimer);
  lpTimer = setTimeout(() => (menuText.value = { text, copyOnly: true }), 450);
};

// The shared touch-handler bundle for a long-pressable bubble — spread onto the element.
// A link keeps the platform's context menu (see lpStartAsst).
const lpProps = (start) => ({
  onTouchStart: start,
  onTouchMove: lpCancel,
  onTouchEnd: lpCancel,
  onContextMenu: (e) => e.target.closest("a") || e.preventDefault(),
});

// Assistant bubble: long-press → a Copy-only sheet (rewind is a user-turn concept). The
// `assistant` flag tells ActionSheet to drop the rewind buttons. `asstLpFired` suppresses the
// click iOS fires on release so a long-press never also tap-copies a code span underneath it.
// A hold on a link is left to iOS's native link menu (preview, Copy Link, Share), which opens
// mid-hold — Web Share can't: a finger going down grants no user activation, only lifting it.
let asstLpFired = false;
const lpStartAsst = (text) => (e) => {
  asstLpFired = false;
  clearTimeout(lpTimer);
  if (e.target.closest("a")) return;
  lpTimer = setTimeout(() => {
    asstLpFired = true;
    menuText.value = { text, assistant: true };
  }, 450);
};

// Tap-to-copy inside a rendered-markdown assistant bubble: a tap on a code block copies the
// whole block, a tap on an inline `code` span copies just that span, a tap on a blockquote
// copies the quote's markdown (agents draft messages-to-forward as quotes; the whole-bubble
// copy is the only other way at that text). Other taps do nothing (the bubble isn't natively
// selectable). Delegation over the marked-generated HTML — no need to attach handlers to
// injected nodes. `src` is the bubble's markdown source, needed to recover a quote's text.
function assistantTap(e, src) {
  if (asstLpFired) {
    asstLpFired = false;
    return; // this click is the tail of a long-press that already opened the sheet
  }
  const code = e.target.closest("pre") || e.target.closest("code");
  if (code) {
    e.preventDefault();
    copyText(code.textContent);
    return;
  }
  const quote = e.target.closest("blockquote");
  if (!quote || e.target.closest("a")) return; // a link inside a quote still navigates
  const index = [...e.currentTarget.querySelectorAll("blockquote")].indexOf(quote);
  const text = blockquoteSource(src, index);
  if (text == null) return;
  e.preventDefault();
  copyText(text);
}

// Markdown source of the `index`-th blockquote in `src`. The rendered HTML carries no
// link back to its source, so re-lex and pair by position: walkTokens visits parents
// before children, the same document order querySelectorAll yields the <blockquote>s,
// so nested quotes pair up too. The tokenizer has already stripped the `> ` prefixes,
// which is what makes the result paste as a standalone message.
function blockquoteSource(src, index) {
  const quotes = [];
  marked.walkTokens(marked.lexer(src), (token) => {
    if (token.type === "blockquote") quotes.push(token.text);
  });
  return quotes[index] ?? null;
}

// Turn index of the checkpoint `upCount` Up-presses from current (the inverse of the render's
// upCountByIndex map) — i.e. where a rewind-to-before-it truncates the thread. -1 if not found
// (stale menu / count drift), signalling "don't truncate".
function keepTurnsForUpCount(turns, upCount) {
  for (const [turnIndex, up] of upCountByIndex(turns)) {
    if (up === upCount) return turnIndex;
  }
  return -1;
}

async function rewind(mode) {
  const m = menuText.value;
  menuText.value = null;
  if (!m) return;
  // Snapshot BEFORE the await: the target's truncation point + the transcript's current disk
  // revision. Rewind is offered only at the prompt (idle), so the tail is stable here.
  const sid = selectedId.value;
  const t = transcript.value;
  const keepTurns = t && t.turns ? keepTurnsForUpCount(t.turns, m.upCount) : -1;
  const rev0 = t ? t.rev : undefined;
  const ok = await action(`/sessions/${encodeURIComponent(sid)}/rewind`, {
    upCount: m.upCount,
    text: m.text,
    mode,
  });
  if (!ok || sid !== selectedId.value) return; // failed (action flashed) or switched away
  if (keepTurns >= 0) rewindFloor.value = { keepTurns, rev: rev0 };
  composerPrefill.value = { text: m.text, sessionId: sid };
}

// Long-press on a session ROW opens the session action sheet (archive). Shares the
// single lpTimer (one press at a time). lpFired suppresses the tap-to-open click that
// iOS fires on release, so a long-press never also navigates into the session.
let lpFired = false;
function rowPress(s) {
  return {
    onPointerDown: () => {
      lpFired = false;
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        lpFired = true;
        sessionMenu.value = s;
        if (navigator.vibrate) navigator.vibrate(8); // a tap of haptic feedback, like iOS
      }, 450);
    },
    onPointerUp: lpCancel,
    onPointerMove: lpCancel,
    onPointerCancel: lpCancel,
    onClick: (e) => {
      if (lpFired) {
        e.preventDefault();
        lpFired = false;
        return;
      }
      open(s.id);
    },
  };
}

async function archiveSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  // If we're viewing the session we just archived, drop back to the list.
  if (selectedId.value === s.id) selectedId.value = null;
  await action(`/sessions/${encodeURIComponent(s.id)}/archive`, {});
}

// Inbox verbs (ADR 0013). Snooze/block are disposals: they kill the pane and park the
// row, so disposing the open session drops back to the list (same as archive). Unpark
// and un-archive only edit the row's lifecycle — no navigation.
async function snoozeSession(preset) {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value === s.id) selectedId.value = null;
  const data = await actionJson(`/sessions/${encodeURIComponent(s.id)}/snooze`, { preset });
  // Toast the resolved wake — a one-tap disposal is otherwise invisible (the sheet
  // closes and the row files under Parked), so a mis-tapped preset would go unnoticed.
  if (data && data.wakeAt) notify(`Snoozed until ${formatWakeAbs(data.wakeAt, Date.now())}`);
}

async function blockSession(note) {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value === s.id) selectedId.value = null;
  await action(`/sessions/${encodeURIComponent(s.id)}/block`, { note });
}

async function unparkSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(`/sessions/${encodeURIComponent(s.id)}/unpark`, {});
}

async function unarchiveSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(`/sessions/${encodeURIComponent(s.id)}/unarchive`, {});
}

// Fork the session: close the sheet, show the same "launching …" hint the new-session flow
// uses (the /fork request BLOCKS until the fork's prompt is live), then open straight into
// the server-determined fork id. The original session is untouched.
async function forkSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  launching.value = listTitle(s);
  try {
    // actionJson flashes + returns null on failure; on success it carries the new fork id.
    const data = await actionJson(`/sessions/${encodeURIComponent(s.id)}/fork`, {});
    if (data && data.sessionId) {
      await refreshSessions();
      open(data.sessionId);
    }
  } finally {
    launching.value = "";
  }
}

// --- views --------------------------------------------------------------

const DOT_COLOR = {
  waiting: "var(--red)",
  running: "var(--mint)",
  ready: "var(--peach)",
  idle: "var(--dim)",
  archived: "var(--dim)",
};
const RANK = { waiting: 0, running: 1, ready: 2, idle: 3, archived: 4 };
const GENERIC_BRANCH = new Set(["main", "master", "develop", "dev", ""]);

// Status indicator as a uniform CSS circle (identical size for every status, unlike the
// mismatched ⏸/⦿/●/○ glyphs): filled disc for active states, hollow ring for idle/archived.
// An UNREAD session (monitor's ⚡ — a completed turn or a block you haven't seen on Mac or
// phone yet) gets a glow ring in its status color, so "glow = go read" at a glance. The
// glow clears the moment you open it (here and, via the bridge, on the Mac too).
const GLOW = {
  waiting: "rgba(255,128,128,0.65)",
  running: "rgba(153,255,228,0.6)",
  ready: "rgba(255,199,153,0.62)",
  idle: "rgba(180,180,180,0.55)",
  archived: "rgba(180,180,180,0.55)",
};
function dotStyle(s) {
  // Blocked-ON-YOU (pending question/approval) is the loudest state: a red disc with a
  // red halo, regardless of the raw status (a question session often reports `ready`).
  if (s.pending) {
    const r = GLOW.waiting;
    return `background:var(--red);box-shadow:0 0 0 4px ${r}, 0 0 9px 2px ${r}`;
  }
  const color = DOT_COLOR[s.status] ?? "var(--dim)";
  const ring = s.status === "idle" || s.status === "archived";
  const base = ring ? `border:1.5px solid ${color}` : `background:${color}`;
  const g = GLOW[s.status] ?? "rgba(255,255,255,0.55)";
  // Firmer ring + a soft blurred halo so unread reads at a glance (not just a faint tint).
  return s.unread ? `${base};box-shadow:0 0 0 4px ${g}, 0 0 9px 2px ${g}` : base;
}

// Recent rank from the repo list (`recent` on base rows); everything else after.
function repoRank(repo) {
  const r = (repos.value || []).find((x) => !x.isWorktree && x.name === repo && x.recent != null);
  return r ? r.recent : Number.MAX_SAFE_INTEGER;
}

// A raw filesystem path or a generic branch is noise as a subtitle — drop it so the
// row falls back to nothing (cleaner) rather than echoing "/tmp/…md" or "main".
function isNoisySub(t) {
  return /^[~/]/.test(t) || /\/[^\s/]+\/[^\s/]+/.test(t) || GENERIC_BRANCH.has(t);
}
// Slug for comparing a branch against the row title — lowercased, non-alnum → hyphen.
function slug(x) {
  return (x || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
// Secondary line: a meaningful summary if we have one; otherwise a real branch name.
// Never a filesystem path, a generic branch ("main"), a repeat of the title, or a branch
// that merely echoes the name ("add-tomba" / "add-tomba-as-enrichment-provider") — all
// noise, so the row falls back to just the name (cleaner than echoing junk).
function subLine(s) {
  const sum = (s.summary || "").replace(/\s+/g, " ").trim();
  if (sum && sum !== listTitle(s) && !isNoisySub(sum)) return sum;
  if (GENERIC_BRANCH.has(s.branch)) return "";
  const name = slug(listTitle(s));
  const branch = slug(s.branch);
  if (name && (branch === name || branch.startsWith(name + "-"))) return "";
  return s.branch;
}

function modifiedMs(s) {
  // Same source as the displayed age (last conversational turn), so the order matches
  // what the rows read rather than following file-mtime noise.
  const t = activityAt(s) ? new Date(activityAt(s)).getTime() : NaN;
  return Number.isFinite(t) ? t : 0; // unknown recency → oldest → bottom
}

// Order for the attention queue: priority first (blocked, then status rank), then
// most-recently-used; older sessions sink to the bottom. (The home list itself renders
// the server's pre-sectioned inbox order.)
function compareSessions(a, b) {
  return (
    (a.unread ? 0 : 1) - (b.unread ? 0 : 1) ||
    (a.pending ? 0 : 1) - (b.pending ? 0 : 1) ||
    (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) ||
    modifiedMs(b) - modifiedMs(a)
  );
}

// Unread sessions — the "go read" queue (monitor's ⚡: completed turns + blocks).
function attentionSessions() {
  return sessions.value.filter((s) => s.unread).sort(compareSessions);
}

// Triage forward: jump to the next session needing attention (cycling past the
// current one); if none remain, fall back to the list. This — not linear up/down — is
// how you work a queue of blocked sessions from the phone.
function gotoNextAttention() {
  const queue = attentionSessions();
  const others = queue.filter((s) => s.id !== selectedId.value);
  if (others.length === 0) return back();
  const cur = queue.findIndex((s) => s.id === selectedId.value);
  const next = cur >= 0 ? queue[(cur + 1) % queue.length] : queue[0];
  open(next.id);
}

// Context-window readout: the bare percent, neutral until it's worth reacting to. The
// thresholds are ABSOLUTE token counts, not percentages — what degrades a session is how
// much context it's carrying, and the same percent means different loads on a 200k vs a
// 1M window.
function usageColor(tokens) {
  return tokens > 500_000 ? "var(--red)" : tokens > 300_000 ? "var(--peach)" : "var(--muted)";
}

// "313.7k" / "1.0M" / "45000" from the statusline's token segment → a number.
function parseTokenCount(s) {
  const m = /([\d.]+)\s*([km])?/i.exec(s);
  if (!m) return null;
  const mult = m[2] ? (m[2].toLowerCase() === "m" ? 1e6 : 1e3) : 1;
  return Number(m[1]) * mult;
}

// The pane's mode line ("⏸ plan mode on", "bypass permissions on") reduced to the one word
// that distinguishes it — the badge shares the title row. The marker glyph renders as a box
// in the app's mono font.
function shortMode(mode) {
  const bare = mode
    .replace(/[⏵⏸]/g, "")
    .replace(/\bmode\b/i, "")
    .replace(/\bon\b\s*$/i, "")
    .trim();
  return /accept edits/i.test(bare) ? "edits" : /bypass/i.test(bare) ? "bypass" : bare.split(/\s+/)[0] || bare;
}

// When a session last did something. `lastTurn` is its newest conversational turn;
// `modified` (the transcript's file mtime) is the fallback — bookkeeping writes and
// bulk resumes push mtime forward with no conversation behind them, so it only stands
// in when the turn timestamp is unavailable (fixtures, or an older server).
function activityAt(s) {
  return s.lastTurn || s.modified;
}

// Concise "time since last activity" — the list column the Mac shows as token %
// (which says nothing about recency). Reading `tick` makes every age re-render on the
// clock below, not only when a refetch replaces the session list.
function formatAge(iso) {
  return formatTimeAgo(iso, { now: tick.value, verbose: true });
}

// Row title mirrors `claude0 list`: the tmux-style AI name (repo is the group header, so
// just the name). Falls back to the summary/branch label only when unnamed.
// The ONE title fallback chain — every surface that titles a session (inbox row,
// detail header, action sheet, history rows) goes through this, so they can't drift.
function listTitle(s) {
  return s.name || s.label || s.summary || s.branch || s.id.slice(0, 8);
}

// Mirrors the static boot spinner in index.html exactly, so when Preact mounts and
// replaces #app the spinner doesn't visibly jump or restart mid-spin.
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

// Last-known scroll offset of the session list, recorded as the user scrolls and
// re-applied when the list re-mounts. Not persisted: it lives for the page's life only.
let listScrollTop = 0;

function List() {
  const all = sessions.value;
  // Restore the list's scroll offset on re-mount (back from a session/history/new-session
  // — the list unmounts while a detail screen shows). Offset, not row: the list live-sorts
  // between visits, so an approximate position beats chasing a moved row. Module-level on
  // purpose — a fresh app launch starts at the top, where attention-first sorting belongs.
  const scrollRef = useRef(null);
  // Layout effect: apply before paint, so the list never flashes a top-of-list frame.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && listScrollTop > 0) el.scrollTop = listScrollTop; // browser clamps a too-large offset
  }, []);
  // Inbox (ADR 0013): rows arrive pre-ordered and pre-sectioned from the server
  // (`inbox.section` per row, payload order = the store's sort) — the client groups
  // by DISPLAYED section: the server tag rerouted between needs-you and running when
  // the row's effective status contradicts it (`displaySection` in shared/sync.js).
  // Status is the fresher fact — the optimistic overlay right after a verb, then the
  // bridge's live capture — while the section tag trails the daemon's 3s snapshot,
  // so a just-sent session files under Running immediately instead of sitting in
  // Needs You until the next snapshot push. Empty sections are omitted; rows
  // without `inbox` (idle panes, History-bound archived) don't show here.
  const SECTIONS = [
    ["needs-you", "needs you"],
    ["running", "running"],
    ["parked", "parked"],
    ["done", "recently done"],
  ];
  const inboxGroups = SECTIONS.map(([key, title]) => {
    // rows keep the server's order within their displayed section: deriveSections owns
    // the sort (needs-you oldest-ignored first), shared with the sidebar
    const rows = all.filter((s) => s.inbox && displaySection(s.inbox.section, s.status, s.pendingScripts) === key);
    return { key, title, rows };
  }).filter((g) => g.rows.length > 0);
  const renderInboxRow = (s) => {
    const ib = s.inbox;
    // Sub-line = repo + the parked detail (wake countdown / block note) only. The
    // summary is deliberately absent: sections mix repos so every row already pays for
    // a repo label, and truncated first-prompt fragments read as bloat at a glance.
    const parked = ib.section === "parked";
    const blocked = ib.note != null;
    const repo = s.repo === "~" ? "home" : s.repo;
    // Background work names itself on the sub-line whatever the status — a workflow by
    // its progress (the same words as the sheet), a script by its label, running agents
    // by count and the newest one's label — so a session that looks idle shows it isn't.
    // A service reads as one, never as a wait.
    const bg = s.background;
    const bgProgress = bg && bg.kind === "workflow" && bg.progress;
    // A stalled workflow leads with it, the same rule as the sheet's row.
    const bgStalled = bgProgress && workflowStalled(bgProgress, tick.value);
    const bgDetail = !bg
      ? ""
      : bg.kind === "workflow"
        ? bgProgress
          ? // the count first, so truncation drops the phase name, never the count
            [workflowCount(bgProgress), bgProgress.phase].filter(Boolean).join(" · ")
          : `🧩 ${bg.label}`
        : bg.kind === "agents"
          ? `🤖 ${bg.count > 1 ? `${bg.count} agents · ` : ""}${bg.label}`
        : bg.kind === "service"
          ? `serving · ${bg.label}`
          : // mid-turn the name's ⏳ mark is suppressed, so the sub-line carries it instead
            `${s.status === "running" ? "⏳ " : ""}${bg.label}`;
    const detail = parked
      ? blocked
        ? ib.note
        : ib.wakeAt
          ? `in ${formatWakeIn(ib.wakeAt, tick.value)}`
          : ""
      : bgDetail;
    const sub = detail ? `${repo} · ${detail}` : repo;
    // Marks are inline prefixes of the name (like ⏳/☾/⏰ always were) — a reserved dot
    // column read as an empty gutter on rows with nothing to say. Pending/unread keep
    // the glowing dot, running keeps its mint, parked shows its state glyph.
    // Row marks speak the tmux window-name vocabulary (⚡ unread, ⏳ script-waiting)
    // and mark the EXCEPTION, never the section's default — a running row inside
    // RUNNING carries nothing, ⏳ earns its place by contradicting the section
    // ("looks running, the AI is actually done"). Marks stack (⚡ is the "have I
    // seen it" axis); the only dot left is the pending alarm.
    // A running session can't be waiting on an answer/approve — a lingering
    // `pending` is snapshot staleness (the verb that started the turn consumed it).
    const pending = s.status === "running" ? null : s.pending;
    const mark = parked
      ? html`<span class="markglyph">${blocked ? "✗" : "☾"}</span>`
      : pending
        ? html`<span class="markdot" style=${dotStyle(s)}></span>`
        : null;
    const zap = s.unread && html`<span class="zapmark" title="unread">⚡</span>`;
    // mid-turn ⏳ contradicts nothing — same rule as the window prefix (desiredPrefix);
    // a service hands the turn back, so it never earns the "still working" mark
    const script = s.status !== "running" && s.pendingScripts > 0 && !(bg && bg.kind === "service");
    return html`
      <button
        type="button"
        class="row inboxrow ${ib.section === "done" ? "done" : ""}"
        key=${s.id}
        ...${rowPress(s)}
        onContextMenu=${(e) => e.preventDefault()}
      >
        <span class="grow">
          <span class="name"
            >${zap}${mark}${ib.woken && html`<span class="wokemark" title="snooze came due">⏰</span>`}${script &&
            html`<span class="scriptmark" title="waiting on background work">⏳</span>`}${listTitle(s)}</span
          >
          ${sub &&
          html`<span class="sub"
            >${repo}${detail && html` · ${bgProgress ? "🧩 " : ""}${bgStalled &&
              html`<span class="warn">stalled ${formatTimeAgo(bgProgress.lastAt, { now: tick.value })}</span> · `}${detail}`}</span
          >`}
        </span>
        ${pending &&
        html`<span class="pendingbadge ${pending === "question" ? "q" : "a"}"
          >${pending === "question" ? "answer" : pending === "dialog" ? "respond" : "approve"}</span
        >`}
        <span class="age">${formatTimeAgo(new Date(ib.since).toISOString(), { now: tick.value })}</span>
      </button>`;
  };
  return html`
    <div class="screen">
      <div class="scroll" ref=${scrollRef} onScroll=${(e) => (listScrollTop = e.currentTarget.scrollTop)}>
        <div class="listhead">
          <h1>portkey<${ProtoTitleStatus} /></h1>
          ${pushEligible.value &&
          html`<button class="bellbtn" onClick=${enablePush} aria-label="Enable notifications">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.7 21a2 2 0 0 1-3.4 0" />
            </svg>
          </button>`}
          <button class="histbtn" onClick=${openHistory} aria-label="Session history">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 3" />
            </svg>
          </button>
          <button class="shellbtn" onClick=${openShell} aria-label="Shell">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 7l5 5-5 5" />
              <path d="M12 17h7" />
            </svg>
          </button>
          <button
            class=${"newbtn" + (pickerLaunch.value && !pickerLaunch.value.error ? " pending" : "")}
            onClick=${openNewSession}
            aria-label="New session"
            aria-description=${pickerLaunch.value && !pickerLaunch.value.error ? `launching ${pickerLaunch.value.label}` : undefined}
          >
            +
          </button>
        </div>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${launching.value && html`<div class="sub" style="padding:4px 4px 10px">launching ${launching.value}…</div>`}
        ${pickerLaunch.value &&
        !pickerLaunch.value.error &&
        !showNewSession.value &&
        html`<div class="sub" role="status" style="padding:4px 4px 10px">launching ${pickerLaunch.value.label}…</div>`}
        ${launchNotice.value &&
        html`<div class=${"launchnotice" + (launchNotice.value.error ? " failed" : "")} role=${launchNotice.value.error ? "alert" : "status"}>
          <button
            type="button"
            class="lnmain"
            onClick=${() => {
              const n = launchNotice.value;
              launchNotice.value = null;
              if (n.error) launchSession(n.repo);
              else if (n.sessionId) open(n.sessionId);
            }}
          >
            ${launchNotice.value.error
              ? html`${launchNotice.value.error} · ${launchNotice.value.label}<span class="act">retry</span>`
              : html`${launchNotice.value.label} is ready<span class="act">open</span>`}
          </button>
          <button type="button" class="lnclose" aria-label="Dismiss" onClick=${() => (launchNotice.value = null)}>✕</button>
        </div>`}
        ${inboxStale.value &&
        html`<div class="staleband">inbox snapshot is stale — showing last known state</div>`}
        ${listStale.value &&
        html`<div class="staleband">list may be out of date — syncing…</div>`}
        ${inboxAware.value &&
        inboxGroups.length === 0 &&
        html`<div class="sub" style="padding:8px">inbox zero — nothing needs you</div>`}
        ${inboxGroups.map(
          (g) => html`
            <div class="group inboxsec" key=${g.key}>
              ${g.key === "done"
                ? html`<button
                    class="repo donesec donetoggle"
                    onClick=${() => (showDone.value = !showDone.value)}
                  >
                    <span class="chev">${showDone.value ? "▾" : "▸"}</span> ${g.title} · ${g.rows.length}
                  </button>`
                : html`<div
                    class="repo ${g.key === "running"
                      ? "runsec"
                      : g.key !== "needs-you"
                        ? ""
                        : g.rows.some((r) => r.pending || r.status === "waiting")
                          ? "needsyou"
                          : "needsyou soft"}"
                  >
                    ${g.title} · ${g.rows.length}
                  </div>`}
              ${(g.key !== "done" || showDone.value) && g.rows.map(renderInboxRow)}
            </div>
          `,
        )}
      </div>
    </div>
  `;
}


async function openShell() {
  showShell.value = true;
  shellRuns.value = null;
  try {
    const r = await fetch("/shell");
    shellRuns.value = r.ok ? (await r.json()).runs : [];
  } catch {
    shellRuns.value = [];
  }
}

// One shell run in the scrollback, in the bang-turn dress: command bubble, stdout rail,
// stderr rail, then a foot naming a non-zero exit or a kill plus when it ran. Wide output
// scrolls sideways rather than wrapping (see .shellrun in index.html) — `ls -l` wrapped
// at phone width is unreadable. Only the latest run shows in full: older ones clamp to
// a few lines behind a tap, since the last output is what the sheet was opened for.
function ShellRunRow({ run, latest }) {
  const [expanded, setExpanded] = useState(false);
  const lines = run.stdout ? run.stdout.replace(/\n$/, "").split("\n") : [];
  const clamped = !latest && !expanded && lines.length > BASH_CLAMP_LINES;
  const shown = clamped ? lines.slice(0, BASH_CLAMP_LINES).join("\n") : lines.join("\n");
  const status = run.exit === null ? "killed" : run.exit !== 0 ? `exit ${run.exit}` : "";
  const foot = [status, run.truncated ? "output truncated" : "", formatTimeAgo(new Date(run.at).toISOString(), { now: tick.value })]
    .filter(Boolean)
    .join(" · ");
  return html`<div class="turn shellrun">
    <div class="bang-cmd"><span class="glyph">$</span>${run.command}</div>
    ${shown && html`<div class="bang-out"><pre>${shown}</pre></div>`}
    ${clamped &&
    html`<div class="bang-more" onClick=${() => setExpanded(true)}>
      … +${lines.length - BASH_CLAMP_LINES} lines
    </div>`}
    ${run.stderr && html`<div class="bang-out err"><pre>${run.stderr.replace(/\n$/, "")}</pre></div>`}
    <div class=${"shellfoot" + (status ? " bad" : "")}>${foot}</div>
    <div class="bang-gap"></div>
  </div>`;
}

// The shell sheet: a one-shot command runner on the host — paste a line (the account
// switch command from whichclaudio is the reason it exists), read what it printed, go
// back to the sessions. Not a terminal: no tty, no interaction, Enter inserts a newline
// so a pasted multi-line command is never fired early. The scrollback is the bridge's
// (memory only), so leaving and returning still shows the last runs.
function Shell() {
  const { rootRef } = useSwipeBack(() => (showShell.value = false));
  const ref = useRef(null);
  const scrollRef = useRef(null);
  const [hasText, setHasText] = useState(false);
  const runs = shellRuns.value;
  const pending = shellPending.value;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [runs, pending]);
  async function run() {
    const el = ref.current;
    const command = el ? el.value.trim() : "";
    if (!command || shellPending.value) return;
    shellPending.value = command;
    el.value = "";
    setHasText(false);
    try {
      const r = await fetch("/shell", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.run) shellRuns.value = [...(shellRuns.value || []), data.run];
      else error.value = data.reason === "busy" ? "a command is still running" : "command failed to run";
    } catch {
      error.value = NO_RESPONSE;
    } finally {
      shellPending.value = "";
    }
  }
  return html`
    <div class="screen" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${() => (showShell.value = false)} aria-label="Back">‹</button>
        <h1 style="margin:0">shell</h1>
      </div>
      <div class="scroll thread" ref=${scrollRef}>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${runs === null && html`<div class="sub" style="padding:8px">loading…</div>`}
        ${runs && runs.length === 0 && !pending && html`<div class="shellhint">one command at a time, run on the host as you from your home directory · no tty, 30s limit · output stays until the bridge restarts</div>`}
        ${runs && runs.map((r, i) => html`<${ShellRunRow} run=${r} latest=${!pending && i === runs.length - 1} key=${r.at} />`)}
        ${pending &&
        html`<div class="turn shellrun">
          <div class="bang-cmd pending"><span class="glyph">$</span>${pending}</div>
          <div class="shellfoot">running…</div>
          <div class="bang-gap"></div>
        </div>`}
      </div>
      <div class="dock">
        <div class="dock-inner">
          <div class="composer">
            <div class="bashfield">
              <span class="bangglyph">$</span>
              <textarea
                ref=${ref}
                rows="1"
                placeholder="command…"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                autocomplete="off"
                disabled=${!!pending}
                onInput=${(e) => setHasText(!!e.target.value.trim())}
              ></textarea>
            </div>
            <button class="send" disabled=${!hasText || !!pending} onClick=${run} aria-label="Run">↑</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

// New-session picker: Recent first (the thumb is already at the top after +), then every
// repo A–Z, names only. A repo's name launches its base checkout in one tap; its trailing
// count opens the worktrees (newest commit first), each launchable. The one warning is a
// base checkout off main/master — a session started there lands on someone's branch.
// Search: every word must match; a query the repo name answers alone keeps worktrees
// folded ("pulse"), otherwise worktrees match on repo + branch + folder + short sha ("pulse
// wh", "second-ask") under their repo. Results rank name-prefix, then Recent, then A–Z;
// Return launches a lone target, or the top repo when its name starts a one-word query.
function NewSession() {
  const list = repos.value;
  const close = () => (showNewSession.value = false);
  const { rootRef } = useSwipeBack(close);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(() => new Set());
  const [announce, setAnnounce] = useState("");
  const headRef = useRef(null);
  const launch = pickerLaunch.value;
  const busy = !!launch && !launch.error;

  // Screen readers land on the heading; leaving returns focus to Home's + button.
  useEffect(() => {
    headRef.current?.focus({ preventScroll: true });
    return () => setTimeout(() => document.querySelector('[aria-label="New session"]')?.focus({ preventScroll: true }), 0);
  }, []);

  const groups = [];
  for (const r of list || []) {
    if (!r.isWorktree) groups.push({ base: r, wts: [] });
    else if (groups.length) groups[groups.length - 1].wts.push(r);
  }
  for (const g of groups) g.wts.sort((a, b) => (b.committedAt || 0) - (a.committedAt || 0));
  const sortKey = (n) => n.replace(/^[^a-z0-9]+/i, ""); // ".dotfiles" sorts under d
  const all = [...groups].sort((a, b) => sortKey(a.base.name).localeCompare(sortKey(b.base.name)));
  const recent = groups.filter((g) => g.base.recent != null).sort((a, b) => a.base.recent - b.base.recent);

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (text) => words.every((w) => text.toLowerCase().includes(w));
  const results = [];
  const targets = [];
  if (words.length) {
    for (const g of groups) {
      const baseHit = hit(g.base.name);
      const wtHits = baseHit ? [] : g.wts.filter((w) => hit(`${g.base.name} ${w.branch} ${dirName(w.path)} ${shortSha(w)}`));
      if (!baseHit && !wtHits.length) continue;
      results.push({ ...g, hits: wtHits, baseHit });
    }
    const q0 = words[0];
    const tier = (g) => (g.base.name.toLowerCase().startsWith(q0) ? 0 : g.base.recent != null ? 1 : 2);
    const rec = (g) => (g.base.recent != null ? g.base.recent : Infinity);
    results.sort((a, b) => tier(a) - tier(b) || rec(a) - rec(b) || a.base.name.localeCompare(b.base.name));
    for (const g of results) targets.push(...(g.baseHit ? [g.base] : g.hits));
  }
  const enterTarget =
    targets.length === 1 || (targets[0] && !targets[0].isWorktree && words.length === 1 && targets[0].name.toLowerCase().startsWith(words[0]))
      ? targets[0]
      : null;

  const summary = !words.length
    ? ""
    : targets.length
      ? `${targets.length} match${targets.length === 1 ? "" : "es"}${enterTarget ? `, return opens ${launchLabel(enterTarget)}` : ""}`
      : `no repo or branch matches ${query.trim()}`;
  useEffect(() => {
    const t = setTimeout(() => setAnnounce(summary), 400); // one announcement per typing pause
    return () => clearTimeout(t);
  }, [summary]);

  const toggle = (g) => {
    const opening = !open.has(g.base.path);
    setOpen((prev) => {
      const next = new Set(prev);
      opening ? next.add(g.base.path) : next.delete(g.base.path);
      return next;
    });
    // Bring the opened worktrees into view, but never scroll their repo row off the top.
    if (opening) {
      setTimeout(() => {
        const wl = document.getElementById(wtListId(g.base));
        const sc = wl?.closest(".scroll");
        if (!wl || !sc || !wl.previousElementSibling) return;
        const view = sc.getBoundingClientRect();
        const below = wl.lastElementChild.getBoundingClientRect().bottom - view.bottom;
        const headroom = wl.previousElementSibling.getBoundingClientRect().top - view.top;
        if (below > 0) sc.scrollBy({ top: Math.min(below + 8, headroom) });
      }, 60);
    }
  };

  // The first match of each query word in bold.
  const hl = (text) => {
    if (!words.length) return text;
    const on = new Array(text.length).fill(false);
    const lower = text.toLowerCase();
    for (const w of words) {
      const i = lower.indexOf(w);
      if (i !== -1) on.fill(true, i, i + w.length);
    }
    const parts = [];
    for (let i = 0; i < text.length; ) {
      let j = i;
      while (j < text.length && on[j] === on[i]) j++;
      parts.push(on[i] ? html`<b>${text.slice(i, j)}</b>` : text.slice(i, j));
      i = j;
    }
    return parts;
  };
  const rowState = (r) => (launch && launch.path === r.path ? launch : null);
  const errLine = (st) => html`<span class="nssub nserr"><span class="vh">, </span>${st.error} — tap to retry</span>`;
  const spinner = html`<span class="nsspin" role="img" aria-label="launching"></span>`;

  const wtRow = (w, pre) => {
    const st = rowState(w);
    const label =
      w.branch === "detached"
        ? html`${hl(dirName(w.path))}<span class="nsdim"> detached</span>`
        : html`${pre && html`<span class="vh">${pre}</span>`}${hl(w.branch.slice(pre.length))}`;
    return html`
      <button type="button" class="nswt" key=${w.path} disabled=${busy && !st} onClick=${() => launchSession(w)}>
        <span class="nstext"><span class="nsname">${label}</span>${st?.error && errLine(st)}</span>
        ${st && !st.error
          ? spinner
          : w.committedAt &&
            html`<span class="nsage"><span class="vh">, committed </span>${formatTimeAgo(w.committedAt, { now: tick.value })}<span class="vh"> ago</span></span>`}
      </button>
    `;
  };
  const wtList = (b, wts) => {
    const pre = sharedPrefix(wts);
    return html`<div class="nswts" role="group" id=${wtListId(b)} aria-label=${`${b.name} worktrees`}>
      ${pre && html`<div class="nswtpre" aria-hidden="true">${pre}</div>`}${wts.map((w) => wtRow(w, pre))}
    </div>`;
  };
  // `disclose`: the All list's rows carry the worktree count; Recent and results don't.
  const baseRow = (g, disclose) => {
    const b = g.base;
    const st = rowState(b);
    const opened = disclose && open.has(b.path);
    const total = g.wts.length;
    return html`
      <div class=${"nsrow" + (opened ? " open" : "")} key=${b.path}>
        <button type="button" class="nsmain" disabled=${busy && !st} onClick=${() => launchSession(b)}>
          <span class="nsname">${hl(b.name)}</span>
          ${st?.error
            ? errLine(st)
            : b.branch &&
              b.branch !== "main" &&
              b.branch !== "master" &&
              html`<span class="nssub nswarn"><span class="vh">, </span>on ${b.branch}</span>`}
        </button>
        ${st && !st.error
          ? spinner
          : disclose &&
            total > 0 &&
            html`<button
              type="button"
              class="nsdisc"
              aria-expanded=${opened}
              aria-controls=${wtListId(b)}
              aria-label=${`${total} worktree${total === 1 ? "" : "s"} in ${b.name}`}
              onClick=${() => toggle(g)}
            >
              ${total}<svg width="8" height="13" viewBox="0 0 8 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5l5 5-5 5" /></svg>
            </button>`}
      </div>
      ${opened && wtList(b, g.wts)}
    `;
  };

  return html`
    <div class="screen newsession" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${close} aria-label="Back">‹</button>
        <h1 tabindex="-1" ref=${headRef}>new session</h1>
      </div>
      <div class="histsearch">
        <input
          type="search"
          enterkeyhint="go"
          aria-label="Search repos and branches"
          placeholder="search repos and branches…"
          autocapitalize="none"
          autocorrect="off"
          spellcheck=${false}
          value=${query}
          onInput=${(e) => setQuery(e.target.value)}
          onKeyDown=${(e) => {
            if (e.key === "Enter" && enterTarget) {
              e.preventDefault();
              launchSession(enterTarget);
            }
          }}
        />
      </div>
      <main class="scroll nsscroll">
        <div class="vh" role="status" aria-live="polite">${busy ? `launching ${launch.label}…` : announce}</div>
        <div class="vh" role="alert">${launch?.error ? `${launch.error}, ${launch.label}. Tap it again to retry.` : ""}</div>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${list === null && html`<div class="nsload" role="img" aria-label="loading repos"></div>`}
        ${list && list.length === 0 && html`<div class="nsempty">No repos found</div>`}
        ${words.length > 0 &&
        list &&
        (results.length
          ? html`<h2 class="repo">results</h2>
              <div class="nsgroup">${results.map((g) => html`${baseRow(g, false)}${g.hits.length > 0 && wtList(g.base, g.hits)}`)}</div>`
          : html`<div class="nsempty">No repo or branch matches<br /><b>“${query.trim()}”</b></div>`)}
        ${!words.length &&
        list &&
        list.length > 0 &&
        html`${recent.length > 0 &&
          html`<h2 class="repo">recent</h2>
            <div class="nsgroup">${recent.map((g) => baseRow(g, false))}</div>`}
          <h2 class="repo nsallcap">all</h2>
          <div class="nsgroup">${all.map((g) => baseRow(g, true))}</div>`}
      </main>
    </div>
  `;
}
// The leading path segment ("marcelmiro/") every named branch in a group shares, shown once
// above the group instead of on each row; "" when fewer than two rows share one.
function sharedPrefix(wts) {
  const named = wts.filter((w) => w.branch !== "detached");
  const first = named[0]?.branch.match(/^[^/]+\//)?.[0];
  return named.length > 1 && first && named.every((w) => w.branch.startsWith(first)) ? first : "";
}
const dirName = (p) => p.split("/").filter(Boolean).pop() || p;
const shortSha = (r) => (r.head || "").slice(0, 7);
const wtListId = (base) => `wts-${base.path.replace(/[^a-zA-Z0-9]/g, "-")}`;

// Day bucket label for History browse mode: today / yesterday / "fri 18 jul".
function dayLabel(iso, now) {
  const d = new Date(iso);
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(new Date(now)) - startOf(d)) / 86400000);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return d
    .toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
    .toLowerCase()
    .replace(/,/g, "");
}

// Snippet text with the first query word that appears in it wrapped for highlight —
// the "why did this row match" cue. Built as elements, never raw HTML.
function highlightSnippet(snippet, query) {
  const words = (query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const lower = snippet.toLowerCase();
  for (const w of words) {
    const i = lower.indexOf(w);
    if (i === -1) continue;
    return html`${snippet.slice(0, i)}<span class="hl">${snippet.slice(i, i + w.length)}</span>${snippet.slice(i + w.length)}`;
  }
  return snippet;
}

// History: the windowless archive. Browse = day-grouped by recency with infinite
// scroll; search = one flat relevance-ranked page with match snippets. Repo chips
// narrow either mode. Rows open the (read-only) thread; restore lives in its dock.
function History() {
  const h = history.value;
  const q = historyQuery.value.trim();
  const { rootRef } = useSwipeBack(() => (showHistory.value = false));
  const rows = h ? h.rows : [];

  // Chips: Recent repos first (the new-session picker's order), then by match count. The
  // server only facets repos under configured repository roots — temp/scratch clones get no chip.
  const chips = h
    ? [...h.repos].sort((a, b) => repoRank(a.repo) - repoRank(b.repo) || b.count - a.count || a.repo.localeCompare(b.repo))
    : [];

  const loadMore = async () => {
    if (!h || !h.before || historyMore.value) return;
    historyMore.value = true;
    await refreshHistory({ before: h.before });
    historyMore.value = false;
  };
  const onScroll = (e) => {
    const el = e.target;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 600) loadMore();
  };

  const renderRow = (row) => {
    const title = listTitle(row);
    // Search shows WHY it matched; browse shows how the session ended (or its summary).
    // Never echo the title as the sub-line.
    const rawSub = q && row.matchSnippet ? row.matchSnippet : row.lastAssistant || row.summary || "";
    const sub = rawSub && rawSub !== title ? rawSub : "";
    return html`
      <button type="button" class="row" key=${row.id} onClick=${() => openHistoryRow(row)}>
        <span
          class="dot"
          style=${`background:${row.isActive ? "var(--mint)" : "transparent"};box-shadow:inset 0 0 0 1.5px ${
            row.isActive ? "var(--mint)" : "rgba(180,180,180,0.55)"
          }`}
        ></span>
        <span class="grow">
          <span class="name">${title}<span class="repotag">${row.repo === "~" ? "home" : row.repo}</span></span>
          ${sub && html`<span class="sub">${q && row.matchSnippet ? highlightSnippet(sub, q) : sub}</span>`}
        </span>
        <span class="age">${formatAge(row.modified)}</span>
      </button>`;
  };

  // Browse mode groups by day (counts are of loaded rows; they fill in as you scroll).
  // Search results stay flat: relevance order isn't chronological.
  const groups = [];
  if (!q) {
    for (const row of rows) {
      const label = dayLabel(row.modified, tick.value);
      let g = groups[groups.length - 1];
      if (!g || g.label !== label) groups.push((g = { label, rows: [] }));
      g.rows.push(row);
    }
  }

  return html`
    <div class="screen" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${() => (showHistory.value = false)} aria-label="Back">‹</button>
        <h1 style="margin:0">history</h1>
      </div>
      <div class="histsearch">
        <input
          type="search"
          placeholder="search sessions…"
          value=${historyQuery.value}
          onInput=${(e) => setHistoryQuery(e.target.value)}
        />
      </div>
      ${chips.length > 1 &&
      html`<div class="chips">
        <button class=${historyRepo.value === "" ? "chip on" : "chip"} onClick=${() => setHistoryRepo("")}>all</button>
        ${chips.map(
          (c) => html`<button
            key=${c.repo}
            class=${historyRepo.value === c.repo ? "chip on" : "chip"}
            onClick=${() => setHistoryRepo(historyRepo.value === c.repo ? "" : c.repo)}
          >
            ${c.repo === "~" ? "home" : c.repo}<span class="chipcount">${c.count}</span>
          </button>`,
        )}
      </div>`}
      <div class="scroll" onScroll=${onScroll}>
        ${h === null && html`<div class="sub" style="padding:8px">loading history…</div>`}
        ${h !== null && rows.length === 0 && html`<div class="sub" style="padding:8px">${q ? "no matches in titles, prompts or transcript ends" : "no sessions"}</div>`}
        ${q
          ? rows.map(renderRow)
          : groups.map(
              (g) => html`
                <div class="group" key=${g.label}>
                  <div class="repo">${g.label}<span class="daycount">${g.rows.length}</span></div>
                  ${g.rows.map(renderRow)}
                </div>
              `,
            )}
        ${historyMore.value && html`<div class="sub" style="padding:8px">loading…</div>`}
      </div>
    </div>
  `;
}

// A folded `!` bash turn: right-aligned peach mono command bubble, then the output as a
// full-width rail — stdout mint (clamped at 8 lines behind a tap-to-expand row), stderr
// red after it. Output is literal text, never markdown. Empty output renders nothing
// (killed mid-command, or a genuinely silent command).
const BASH_CLAMP_LINES = 8;
function BashTurn({ bash, upCount, canCode }) {
  const [expanded, setExpanded] = useState(false);
  const lines = bash.stdout ? bash.stdout.split("\n") : [];
  const clamped = !expanded && lines.length > BASH_CLAMP_LINES;
  const shown = clamped ? lines.slice(0, BASH_CLAMP_LINES).join("\n") : bash.stdout;
  return html`<div class="turn">
    <div class="bang-cmd" ...${lpProps(lpStart("!" + bash.command, upCount, canCode))}>
      <span class="glyph">!</span>${bash.command}
    </div>
    ${bash.stdout && html`<div class="bang-out"><pre>${shown}</pre></div>`}
    ${clamped &&
    html`<div class="bang-more" onClick=${() => setExpanded(true)}>
      … +${lines.length - BASH_CLAMP_LINES} lines
    </div>`}
    ${bash.stderr && html`<div class="bang-out err"><pre>${bash.stderr}</pre></div>`}
    <div class="bang-gap"></div>
  </div>`;
}

// The harness assigns each teammate a color name so multi-agent chatter scans by
// sender; map the names onto the Vesper-adjacent tokens (unknown names → muted).
const TM_COLORS = {
  green: "var(--mint)",
  yellow: "var(--yellow)",
  red: "var(--red)",
  orange: "var(--peach)",
  pink: "var(--red)",
  blue: "var(--tm-blue)",
  cyan: "var(--tm-blue)",
  purple: "var(--tm-purple)",
};

// A substantive teammate message (it carries a summary): a bylined left bubble —
// colored sender id + chevron, the summary as the readable line, and the full payload
// behind the chevron. JSON bodies pretty-print; anything else renders as markdown
// (reports are agent prose, same trust level as assistant output). The toggle lives on
// the byline+summary only, so selecting text in an expanded body can't collapse it.
// Head preview for agent-message reports, which carry no summary — first non-empty
// body line, ellipsized so a long opening sentence doesn't balloon the collapsed row.
function firstLine(body) {
  const line = (body.split("\n").find((l) => l.trim()) || "").trim();
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}

function TeammateRow({ msg }) {
  const [open, setOpen] = useState(false);
  const tint = TM_COLORS[msg.color] || "var(--muted)";
  let body = msg.body;
  let isJson = false;
  try {
    body = JSON.stringify(JSON.parse(msg.body), null, 2);
    isJson = true;
  } catch {}
  // A background agent's report is addressed from its hex agentId — byline it with the
  // agent's description instead. Named teammates ("ux") match no agentId and keep their name.
  const agent = ((transcript.value && transcript.value.subagents) || []).find((a) => a.agentId === msg.id);
  return html`<div class="tm-bubble" style=${`border-left-color:${open ? tint : "var(--border)"}`}>
    <div class="tm-head" onClick=${() => setOpen(!open)}>
      <div class="tm-byline"><span style=${`color:${tint}`}>🤝 ${(agent && agent.description) || msg.id}</span><span class="tm-chev">${open ? "▾" : "▸"}</span></div>
      <div class="tm-sum">${msg.summary || firstLine(msg.body)}</div>
    </div>
    ${open &&
    (isJson
      ? html`<pre class="tm-body">${body}</pre>`
      : html`<div class="tm-body md" dangerouslySetInnerHTML=${{ __html: md(body) }}></div>`)}
  </div>`;
}

// The subagent an Agent chip drills into: the call's `description` is the same string
// the harness writes to the agent's meta.json (a duplicate description → first match).
function agentFor(description) {
  const list = (transcript.value && transcript.value.subagents) || [];
  return description ? list.find((a) => a.description === description) || null : null;
}

// Seconds → "42s" / "3m 07s" / "1h 12m" for the running-tool timer.
function fmtElapsed(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// Re-render once a second while mounted (the live chip's elapsed timer).
function useTick(on) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

// Display path for a chip: repo-relative when inside the session's cwd (a worktree's
// absolute path is all prefix noise — only the repo and filename read), else with the
// home dir shortened to ~. Display-only; tap targets keep the absolute path.
function relPath(p, t) {
  if (!p) return p;
  if (t && t.cwd && p.startsWith(t.cwd + "/")) return p.slice(t.cwd.length + 1);
  return p.replace(/^\/Users\/[^/]+\//, "~/");
}

// One tool call → a compact chip: `▸ Name label`, one ellipsized line. Success is the
// norm and says nothing; a failed call gets a light trailing "failed". Tapping toggles the full label plus what
// came back (first line + line count); an Agent chip taps into its subagent instead.
// The chip whose call is the session's in-flight tool renders live (pulsing dot, elapsed
// since its record landed) so it turns into the finished chip in place.
// Edit/Read chips: the dir shrinks (dimmed, ellipsized) and the basename never does — the
// filename must survive any width, the same treatment as the changed-files list.
function ToolChip({ b, at }) {
  const [open, setOpen] = useState(false);
  const input = b.input || {};
  const name = b.name || "tool";
  const t = transcript.value;
  const rawPath = editedPath(input);
  // Display repo-relative when the file sits under the session's cwd — an absolute
  // worktree path is all prefix noise. The absolute path stays on `input` for taps.
  const path = relPath(rawPath, t);
  const isEdit = (EDIT_TOOLS.has(name) || name === "Read") && !!path;
  const agent = name === "Agent" ? agentFor(input.description) : null;
  const live = !!(t && t.pendingTool && t.pendingTool.toolUseId === b.id && !b.result);
  useTick(live && !!at);
  const res = b.result;
  const skill = input.skill ? `${input.skill}${input.args ? ` ${input.args}` : ""}` : "";
  const arg =
    input.command ||
    (isEdit ? "" : path) ||
    input.pattern ||
    skill ||
    input.description ||
    input.url ||
    input.query ||
    input.summary ||
    "";
  const details = [];
  if (input.description && input.description !== arg) details.push(input.description);
  // Result line: an error always shows; a success only for tools whose output is the
  // point (an Edit's "file updated" line says nothing).
  const showRes = res && (!res.ok || !isEdit) && res.head;
  const elapsed = live && at ? fmtElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))) : "";
  const cls = `tool${isEdit ? " edit" : ""}${open ? " open" : ""}${live ? " live" : ""}`;
  const onTap = agent ? () => openAgent(agent, (t && t.subagents) || []) : () => setOpen(!open);
  // Label is a flex row: the name never shrinks, the argument (or an edit's dir) is the
  // one part that ellipsizes, and the trailing failure notice, timer and chevron never get clipped.
  let label;
  if (isEdit) {
    const slash = path.lastIndexOf("/");
    label = html`<span class="tname">▸ ${name}</span
      ><span class="tpath"
        ><span class="fl-dir">${slash >= 0 ? path.slice(0, slash + 1) : ""}</span
        ><span class="fl-base">${slash >= 0 ? path.slice(slash + 1) : path}</span></span
      >`;
  } else {
    label = html`<span class="tname"
        >${live ? html`<span class="livedot">⦿</span>` : "▸"} ${name}${input.subagent_type &&
        html` <span class="tsub">${input.subagent_type}</span>`}${input.to &&
        html` <span class="tsub">→ ${input.to}</span>`}</span
      >${arg && html`<span class="arg">${arg}</span>`}`;
  }
  return html`<div class=${cls} onClick=${onTap}>
    <div class="tlabel">
      ${label}${res && !res.ok && html`<span class="tres">failed</span>`}${elapsed &&
      html`<span class="elapsed">· ${elapsed}</span>`}${agent && html`<span class="tchev">›</span>`}
    </div>
    ${open && details.length > 0 && html`<div class="tdetail">${details.join("\n")}</div>`}
    ${open &&
    input.message &&
    html`<div class="tdetail md" dangerouslySetInnerHTML=${{ __html: md(input.message) }}></div>`}
    ${open &&
    showRes &&
    html`<div class=${`tdetail${res.ok ? "" : " bad"}`}>
      ${res.head}${res.lines > 1 && html` <span class="tlines">· ${res.lines} lines</span>`}
    </div>`}
  </div>`;
}

// ≥3 consecutive tool-only assistant records read as one burst of work. Collapsed to a
// one-line tally when the burst predates the user's last prompt (it's history they've
// already been told about — ADR 13's freshness boundary); expanded while it's the work
// since that prompt. Tapping the tally expands it in place.
function ToolBurst({ turns, collapsed }) {
  const [open, setOpen] = useState(!collapsed);
  if (open) {
    return html`<div class="turn">
      ${turns.map((tn, k) => html`<${Turn} key=${k} turn=${tn} upCount=${0} canCode=${false} />`)}
      ${collapsed && html`<div class="burst-less" onClick=${() => setOpen(false)}>▴ collapse</div>`}
    </div>`;
  }
  const counts = new Map();
  const files = new Set();
  let failed = 0;
  for (const tn of turns) {
    for (const b of tn.content || []) {
      counts.set(b.name, (counts.get(b.name) || 0) + 1);
      if (b.result && !b.result.ok) failed++;
      const p = editedPath(b.input || {});
      if (p) files.add(p.slice(p.lastIndexOf("/") + 1));
    }
  }
  const total = [...counts.values()].reduce((a, c) => a + c, 0);
  const names = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
  const fl = [...files];
  const fileNote = fl.length ? ` · ${fl.slice(0, 2).join(", ")}${fl.length > 2 ? ` +${fl.length - 2}` : ""}` : "";
  return html`<div class="turn">
    <div class="tool burst" onClick=${() => setOpen(true)}>
      <div class="tlabel">
        <span class="tname">▸ ${total} tool calls${failed > 0 && html` <span class="tres">· ${failed} failed</span>`}</span>
        <span class="arg">· ${names}${fileNote}</span>
      </div>
    </div>
  </div>`;
}

// A turn that is nothing but tool calls — the unit ToolBurst groups. An answered
// question (qa) is conversation, not plumbing — never swallowed into a burst tally.
const isToolOnlyTurn = (turn) =>
  turn.role === "assistant" &&
  !turn.compactSummary &&
  !turn.command &&
  !turn.bash &&
  !turn.teammate &&
  (turn.content || []).length > 0 &&
  turn.content.every((b) => b.type === "tool_use" && !b.qa);

// Time-gap label between turns: the clock alone today, "Yesterday 13:06", else "24/08 13:06".
// Hard-coded 24h + dd/MM like shared/wake-abs.js — locale-sensitive Intl formatting is
// deliberately not relied on in this repo (CLAUDE.md, Conventions).
function fmtGap(ms) {
  const d = new Date(ms);
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${time}`;
}

// A history image: skeleton → the image (tap for full-screen) via the low-priority loader
// (pumpImages), or the plain "🖼 image" chip when it can't be read back. Mount it keyed by
// `src`, not the ref alone: its phase and loader slot belong to one image, Detail stays
// mounted across session switches with turns keyed by index, and a fork shares its parent's
// record uuids (the seeded transcript is a copy).
const imageSrc = (ref) => `/sessions/${encodeURIComponent(selectedId.value)}/image/${ref}`;
function TranscriptImage({ src }) {
  const known = imgLoaded.has(src);
  const [phase, setPhase] = useState(known ? "loading" : "wait"); // wait → loading → shown | failed
  const holding = useRef(false); // owns one of the loader's slots
  const release = () => {
    if (!holding.current) return;
    holding.current = false;
    imgActive--;
    pumpImages();
  };
  useEffect(() => {
    if (known) return undefined;
    let hung = 0;
    const start = () => {
      holding.current = true;
      setPhase("loading");
      // An <img> has no abort timeout: a request lost to a tunnel black hole hangs for the
      // platform default, so give its slot back (it keeps loading) after the API timeout.
      hung = setTimeout(release, API_TIMEOUT_MS);
    };
    imgWaiting.push(start);
    pumpImages();
    return () => {
      clearTimeout(hung);
      const i = imgWaiting.indexOf(start);
      if (i >= 0) imgWaiting.splice(i, 1);
      release();
    };
  }, [src]);
  if (phase === "failed") return html`<div class="imgmark">🖼 image</div>`;
  return html`<div class=${"himg" + (phase === "shown" ? "" : " skel")}>
    ${phase !== "wait" &&
    html`<img
      src=${src}
      alt="image"
      fetchpriority="low"
      onLoad=${() => {
        imgLoaded.add(src);
        setPhase("shown");
        release();
      }}
      onError=${() => {
        setPhase("failed");
        release();
      }}
      onClick=${() => (lightbox.value = src)}
    />`}
  </div>`;
}

// Inset, framed and over a blurred app, so a screenshot of this same screen still reads as a
// preview; it eases in and out instead of flashing. Any tap closes it.
function Lightbox() {
  const [closing, setClosing] = useState(false);
  if (!lightbox.value) return null;
  return html`<div
    class=${"lightbox" + (closing ? " closing" : "")}
    onClick=${() => setClosing(true)}
    onAnimationEnd=${(e) => {
      if (!closing || e.target !== e.currentTarget) return;
      setClosing(false);
      lightbox.value = null;
    }}
  >
    <img src=${lightbox.value} alt="image" />
    <button class="lightbox-x" aria-label="Close">×</button>
  </div>`;
}

// One conversational turn → a sequence of chat elements: text blocks become
// bubbles (user right / assistant left), tool calls become chips (ToolChip), image
// attachments become a 🖼 marker; thinking is omitted and tool results survive only as
// the summary folded into each chip.
function Turn({ turn, upCount, canCode }) {
  // Post-compaction summary (with the /compact that asked for it folded in by the parser):
  // one quiet divider row, not a giant user bubble. Tap reveals the summary verbatim.
  if (turn.compactSummary) return html`<${CompactRow} turn=${turn} />`;

  // An executed slash command, with or without args. One rendering: a normal user bubble
  // with the command name as inline mono text, so "/loop fix the tests…" and "/compact"
  // read as the same kind of thing the user said. Not a rewind checkpoint (content is
  // empty, so isPromptTurn already excludes it) — long-press is copy-only.
  if (turn.command) {
    // Single-line template: .bubble is pre-wrap, so template newlines would render.
    return html`<div class="turn">
      <div class="bubble user" ...${lpProps(lpStartCopyOnly(turn.command))}>${commandBody(turn.command)}</div>
    </div>`;
  }

  // A `!` bash command (input + output records folded into one turn by the parser).
  // Unlike slash commands, a bash turn IS a rewind checkpoint (Claude's picker lists it),
  // so the command bubble gets the full user long-press: rewind targets the checkpoint
  // and the prefill restores the literal `!cmd` the user typed.
  if (turn.bash) {
    return html`<${BashTurn} bash=${turn.bash} upCount=${upCount} canCode=${canCode} />`;
  }

  // Teams mailbox delivery — a teammate session's message injected as a user record,
  // never a user bubble: the human didn't type it. Messages carrying a summary are
  // reports worth reading (bylined bubble); bare idle pings are plumbing, collapsed to
  // one near-invisible line per turn. No long-press handlers — no text to restore.
  if (turn.teammate) {
    // Idle = a bare idle_notification ping without a lifted summary. "No summary" alone
    // isn't enough: agent-message reports carry no summary attribute but are real content.
    const isIdle = (m) => !m.summary && /"type"\s*:\s*"idle_notification"/.test(m.body);
    const reports = turn.teammate.filter((m) => !isIdle(m));
    const idle = turn.teammate.filter(isIdle);
    return html`<div class="turn">
      ${reports.map((m, i) => html`<${TeammateRow} key=${i} msg=${m} />`)}
      ${idle.length > 0 &&
      html`<div class="tm-idle">
        ${idle.map(
          (m, i) =>
            html`<span style=${`color:${TM_COLORS[m.color] || "var(--dim)"}`}>${m.id}</span>${i < idle.length - 1 ? ", " : ""}`,
        )}
        ${" went idle"}
      </div>`}
    </div>`;
  }

  // Interrupt / system markers ("[Request interrupted by user…]") render as a dim event
  // line, never a user bubble — they're not typed messages and aren't rewind checkpoints.
  const marker = turnMarkerText(turn);
  if (marker) {
    return html`<div class="turn"><div class="sysline">⊘ ${marker.replace(/^\[|\]$/g, "")}</div></div>`;
  }

  const role = turn.role === "user" ? "user" : "assistant";
  const els = [];
  for (const b of turn.content || []) {
    if (b.type === "image") {
      els.push(
        b.ref
          ? html`<${TranscriptImage} key=${imageSrc(b.ref)} src=${imageSrc(b.ref)} />`
          : html`<div class="imgmark">🖼 image</div>`,
      );
      continue;
    }
    // User captions arrive prefixed with "[Image #N]" markers and "[File: <path>]" refs —
    // strip for display (🖼/📎 chips convey them; keep the raw text for long-press/rewind).
    if (b.type === "text" && role === "user") {
      for (const name of attachedFileNames(b.text)) els.push(html`<div class="imgmark">📎 ${name}</div>`);
    }
    const shown = b.type === "text" ? (role === "user" ? stripAttachmentPrefix(b.text) : b.text) : "";
    if (b.type === "text" && shown && shown.trim()) {
      // Assistant text is markdown-rendered; user text stays literal (it's what you typed).
      els.push(
        role === "assistant"
          ? html`<div
              class="bubble assistant md"
              onClick=${(e) => assistantTap(e, b.text)}
              ...${lpProps(lpStartAsst(b.text))}
              dangerouslySetInnerHTML=${{ __html: md(shown) }}
            ></div>`
          : html`<div
              class="bubble user"
              ...${lpProps(lpStart(b.text, upCount, canCode))}
            >${shown}</div>`,
      );
    } else if (b.type === "tool_use") {
      // An answered question renders as the exchange it was — the question as a muted
      // left line, the picked answer as a compact right-side bubble — instead of an
      // opaque AskUserQuestion chip. Unanswered/declined/unparseable fall back to the chip.
      if (b.qa) {
        for (const p of b.qa) {
          els.push(html`<div class="qa-q">${p.q}</div><div class="qa-a">${p.a}</div>`);
        }
      } else {
        els.push(html`<${ToolChip} b=${b} at=${turn.at} />`);
      }
    }
  }
  return els.length ? html`<div class="turn">${els}</div>` : null;
}

// The server's /answer takes one selection PER QUESTION (a prompt may carry several):
// each entry is a number (single-select) or number[] (multi-select), in question order.
function QuestionCard({ questions, toolUseId }) {
  // Optimistic: drop the card the instant an option is tapped — the composer takes the
  // dock immediately instead of waiting out the POST + transcript refetch. Reverts with
  // a bespoke message on failure. Raw fetch (not action(), which auto-flashes the raw
  // reason code). After a SUCCESSFUL answer there is no idle transcript poll and a
  // swallowed answer produces no SSE event, so a verify timer drives the refetch: if
  // the SAME question is still open ~8s after the server accepted, the answer didn't
  // land — re-show the card so the user can retry, instead of hiding it forever.
  // (The old blind 5s timer re-showed the card during ordinarily-slow successful
  // resolutions, inviting the double-tap this replaced.)
  const post = (selections) => {
    const id = selectedId.value;
    decidingQuestion.value = { id, toolUseId };
    // An answered question resumes the turn — optimistic running, like a send.
    setStatusOverlay(id, "running");
    const active = () => {
      const dq = decidingQuestion.value;
      return dq && dq.id === id && dq.toolUseId === toolUseId;
    };
    fetch(`/sessions/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ selections, toolUseId }),
    })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        if (!active()) return; // reconciled or superseded while the POST was in flight
        if (d && d.ok) {
          refreshTranscriptSoon();
          refreshSessionsSoon();
          setTimeout(() => {
            if (!active()) return;
            if (selectedId.value !== id) return (decidingQuestion.value = null); // left the session
            refreshTranscript().then(() => {
              if (!active()) return; // the refetch reconciled it — answer landed
              decidingQuestion.value = null;
              flashError("✗ answer may not have landed — try again");
            });
          }, 8000);
        } else {
          decidingQuestion.value = null;
          clearStatusOverlay(id); // the answer didn't land — no turn is resuming
          const reason = (d && d.reason) || "answer failed";
          if (reason === "stale-question") {
            flashError("✗ question changed — refreshing");
            refreshTranscript();
          } else if (reason === "not-presented") {
            flashError("✗ couldn't reach the prompt — check the Mac");
          } else {
            flashError(`✗ ${reason}`);
          }
        }
      })
      .catch(() => {
        if (active()) decidingQuestion.value = null;
        clearStatusOverlay(id);
        flashError(`✗ ${NO_RESPONSE}`);
      });
  };
  // "Chat about this": decline the whole prompt (regardless of wizard step) so the agent
  // yields and waits for a typed message. Optimistically flip to the composer + focus it;
  // a bare fetch (not action(), whose refreshTranscript would flicker the card back before
  // the deny resolves) drives the server, reverting only on failure.
  const chat = () => {
    const id = selectedId.value;
    clarifying.value = id;
    composerPrefill.value = { text: "", sessionId: id }; // focus composer → raise keyboard
    const revert = (reason) => {
      flashError(`✗ ${reason}`);
      if (clarifying.value === id) clarifying.value = null;
    };
    fetch(`/sessions/${encodeURIComponent(id)}/clarify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        // not-presented = the question isn't answerable right now (picker not on
        // screen, a permission prompt is up, or someone's typing in it at the desk) —
        // say so rather than echo the code.
        if (d && d.ok === false) {
          revert(d.reason === "not-presented" ? "question is busy on the desk — try again" : d.reason || "clarify failed");
          return;
        }
        // The deny resolving produces no reliable broadcast, so drive the reconcile
        // ourselves — same shape as the answer path's verify timer. The old blind 5s
        // timeout re-showed the card from STALE data whenever nothing had refetched in
        // between; only a question still open in a fresh transcript may re-show it.
        refreshTranscriptSoon();
        setTimeout(() => {
          if (clarifying.value !== id) return; // reconciled — the question resolved
          if (selectedId.value !== id) return (clarifying.value = null); // left the session
          refreshTranscript().then(() => {
            if (clarifying.value !== id) return; // the refetch reconciled it — deny landed
            clarifying.value = null;
            flashError("✗ chat about this may not have landed — try again");
          });
        }, 8000);
      })
      .catch(() => revert(NO_RESPONSE));
  };
  return html`
    <div class="qwrap">
      ${questions.length > 1
        ? html`<${MultiQuestionCard} questions=${questions} post=${post} />`
        : html`<${SingleQuestionCard} q=${questions[0]} post=${post} />`}
      <button class="chat-about" onClick=${chat}>💬 Chat about this</button>
    </div>
  `;
}

// Single question — multiSelect: accumulate a set + explicit Submit. single-select:
// tap an option to answer immediately. Options scroll in a capped card (#2).
function SingleQuestionCard({ q, post }) {
  const multi = q.multiSelect;
  const [sel, setSel] = useState(() => new Set());
  const toggle = (i) => {
    const next = new Set(sel);
    next.has(i) ? next.delete(i) : next.add(i);
    setSel(next);
  };
  return html`
    <div class="card alert qcard">
      <div class="who">question${multi ? " · select all that apply" : ""}</div>
      <div class="qtext">${q.question}</div>
      <div class="opts">
        ${q.options.map(
          (o, i) => html`
            <button
              class="opt ${multi && sel.has(i) ? "sel" : ""}"
              key=${i}
              onClick=${() => (multi ? toggle(i) : post([i]))}
            >
              <span class="opt-head">
                ${multi && html`<span class="opt-check">${sel.has(i) ? "☑" : "☐"}</span>`}
                <span class="opt-label">${o.label}</span>
              </span>
              ${o.description && html`<span class="opt-desc">${o.description}</span>`}
              ${o.preview && html`<pre class="opt-preview">${o.preview}</pre>`}
            </button>
          `,
        )}
      </div>
      ${multi &&
      html`<button
        class="opt-submit"
        disabled=${sel.size === 0}
        onClick=${() => post([[...sel].sort((a, b) => a - b)])}
      >
        Submit${sel.size ? ` (${sel.size})` : ""}
      </button>`}
    </div>
  `;
}

// Multi-question wizard — one question per screen, Back/Next, final Submit posts a
// per-question selection array. single-select = tap-to-select; multi-select = checkboxes.
// Submit needs every single-select answered (a multi-select may be left empty).
function MultiQuestionCard({ questions, post }) {
  const [step, setStep] = useState(0);
  // picks[i]: a number (single-select, null until chosen) or a Set (multi-select).
  const [picks, setPicks] = useState(() => questions.map((q) => (q.multiSelect ? new Set() : null)));
  const q = questions[step];
  const multi = q.multiSelect;
  const pick = picks[step];
  const last = step === questions.length - 1;

  const update = (next) => {
    const copy = picks.slice();
    copy[step] = next;
    setPicks(copy);
  };
  const toggle = (i) => {
    const next = new Set(pick);
    next.has(i) ? next.delete(i) : next.add(i);
    update(next);
  };
  const ready = questions.every((qq, i) => (qq.multiSelect ? true : picks[i] != null));
  const submit = () =>
    post(questions.map((qq, i) => (qq.multiSelect ? [...picks[i]].sort((a, b) => a - b) : picks[i])));

  return html`
    <div class="card alert qcard">
      <div class="who">
        question ${step + 1} of ${questions.length}${multi ? " · select all that apply" : ""}
      </div>
      <div class="qtext">${q.question}</div>
      <div class="opts">
        ${q.options.map(
          (o, i) => html`
            <button
              class="opt ${multi ? (pick.has(i) ? "sel" : "") : pick === i ? "sel" : ""}"
              key=${i}
              onClick=${() => (multi ? toggle(i) : update(i))}
            >
              <span class="opt-head">
                ${multi
                  ? html`<span class="opt-check">${pick.has(i) ? "☑" : "☐"}</span>`
                  : html`<span class="opt-check">${pick === i ? "◉" : "◯"}</span>`}
                <span class="opt-label">${o.label}</span>
              </span>
              ${o.description && html`<span class="opt-desc">${o.description}</span>`}
              ${o.preview && html`<pre class="opt-preview">${o.preview}</pre>`}
            </button>
          `,
        )}
      </div>
      <div class="qnav">
        <button class="opt-submit" disabled=${step === 0} onClick=${() => setStep(step - 1)}>
          Back
        </button>
        ${last
          ? html`<button class="opt-submit" disabled=${!ready} onClick=${submit}>Submit</button>`
          : html`<button class="opt-submit" onClick=${() => setStep(step + 1)}>Next</button>`}
      </div>
    </div>
  `;
}

// Commands that can lose data / escalate / hit the network — surfaced loudly so a
// remote, eyes-off approval isn't a same-looking tap as a harmless one.
const DESTRUCTIVE = /\b(rm\s+-[a-z]*[rf]|rmdir|git\s+(push|reset|clean)|sudo|dd\b|mkfs|chmod\s+-R|chown\s+-R|truncate|shutdown|reboot|kill(all)?)\b|>\s*\/|:\(\)\s*\{/;

function ApprovalCard({ approval }) {
  const input = approval.input || {};
  const detail = input.command || input.file_path || "";
  const risky = typeof input.command === "string" && DESTRUCTIVE.test(input.command);
  // Optimistic: clear the card on tap (Allow flips the dock to the running tool / composer
  // instantly); revert on failure, safety-timeout if the prompt somehow stays up.
  function decide(decision) {
    const id = selectedId.value;
    deciding.value = id;
    // Allow unblocks the tool — the turn resumes running; the overlay says so now
    // rather than after the server's recompute. (Deny also resumes: Claude continues
    // the turn with the refusal.)
    setStatusOverlay(id, "running");
    action(`/sessions/${encodeURIComponent(id)}/decision`, { decision }).then((ok) => {
      if (!ok) {
        clearStatusOverlay(id);
        if (deciding.value === id) deciding.value = null;
      }
    });
    setTimeout(() => {
      if (deciding.value === id) deciding.value = null;
    }, 5000);
  }
  return html`
    <div class="card alert acard">
      <div class="who ${risky ? "danger" : ""}">approve · ${approval.tool}</div>
      ${input.description && html`<div class="approve-desc">${input.description}</div>`}
      ${detail && html`<pre class=${risky ? "cmd-danger" : ""}>${detail}</pre>`}
      ${risky && html`<div class="risk-tag">⚠ destructive — review carefully</div>`}
      <div class="approve-btns">
        <button class="btn-deny" onClick=${() => decide("deny")}>Deny</button>
        <button class="btn-allow" onClick=${() => decide("allow")}>Allow</button>
      </div>
    </div>
  `;
}

// A Claude Code dialog covering the input box (e.g. the "Switch model?" confirm), scraped
// from the pane. Tapping an option walks the pane's cursor there and confirms; the label
// rides along so the bridge refuses if the dialog changed underneath. Optimistic like
// ApprovalCard: the card clears on tap, reverts on failure.
function DialogCard({ dialog }) {
  function post(body) {
    const pin = { id: selectedId.value, sig: dialogSig(dialog) };
    decidingDialog.value = pin;
    const clear = () => {
      if (decidingDialog.value === pin) decidingDialog.value = null;
    };
    action(`/sessions/${encodeURIComponent(pin.id)}/dialog`, body).then((ok) => ok || clear());
    setTimeout(clear, 5000);
  }
  const [title, ...rest] = dialog.text;
  return html`
    <div class="card alert qcard">
      <div class="who">dialog on the terminal</div>
      ${title && html`<div class="qtext">${title}</div>`}
      ${rest.map((line) => html`<div class="opt-desc">${line}</div>`)}
      <div class="opts">
        ${dialog.options.map(
          (label, i) => html`
            <button class="opt" key=${i} onClick=${() => post({ option: i, label })}>
              <span class="opt-label">${label}</span>
            </button>
          `,
        )}
      </div>
      <button class="chat-about" onClick=${() => post({ dismiss: true })}>Dismiss (Esc)</button>
    </div>
  `;
}

// In-flight tool with NO decision required (e.g. auto-approved) whose tool_use record
// hasn't reached the thread yet — a live chip standing in until ToolChip takes over in
// place. Read-only info, never Allow/Deny. Its timer counts from when this client first
// saw the call (hook events carry no timestamp); bounded so the map can't grow forever.
const liveSeen = new Map();
function liveSince(toolUseId) {
  if (!toolUseId) return null;
  if (!liveSeen.has(toolUseId)) {
    if (liveSeen.size >= 50) liveSeen.delete(liveSeen.keys().next().value);
    liveSeen.set(toolUseId, Date.now());
  }
  return liveSeen.get(toolUseId);
}
function RunningTool({ tool }) {
  const detail =
    tool.command || relPath(tool.filePath, transcript.value) || tool.pattern || tool.description || "";
  const since = liveSince(tool.toolUseId);
  useTick(!!since);
  const elapsed = since ? fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000))) : "";
  return html`<div class="tool live">
    <div class="tlabel">
      <span class="tname"><span class="livedot">⦿</span> ${tool.name}</span>${detail &&
      html`<span class="arg">${detail}</span>`}${elapsed && html`<span class="elapsed">· ${elapsed}</span>`}
    </div>
  </div>`;
}

// A finished compaction as a divider: "compacted · 82% → 9%" — how full the context was
// before and after, over the window the statusline reports (the same percent the dock
// shows); token counts when there's no statusline to size against (an archived session).
function CompactRow({ turn }) {
  const [open, setOpen] = useState(false);
  const c = turn.compact || {};
  const sl = transcript.value && transcript.value.statusline;
  const size = sl ? parseTokenCount(sl.split(" • ")[0].split("/")[1] || "") : null;
  const k = (n) => `${Math.round(n / 1000)}k`;
  const sized = c.preTokens != null && c.postTokens != null;
  const change = !sized
    ? ""
    : size
      ? `${Math.round((c.preTokens * 100) / size)}% → ${Math.round((c.postTokens * 100) / size)}%`
      : `${k(c.preTokens)} → ${k(c.postTokens)}`;
  const args = c.command ? c.command.replace(/^\/compact\s*/, "") : "";
  const details = [
    args && `/compact ${args}`,
    sized && `${k(c.preTokens)} → ${k(c.postTokens)} tokens`,
    c.durationMs != null && `took ${fmtElapsed(Math.round(c.durationMs / 1000))}`,
  ].filter(Boolean);
  const text = (turn.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n\n");
  return html`<div class="compact-row-wrap">
    <button class="compact-row" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <span class="compact-rule"></span>
      <span class="compact-label">↻ ${c.trigger === "auto" ? "auto-compacted" : "compacted"}${change && ` · ${change}`}</span>
      <span class="compact-rule"></span>
    </button>
    ${open &&
    html`<div class="compact-panel">
      <div class="md" dangerouslySetInnerHTML=${{ __html: md(text) }}></div>
      ${details.length > 0 && html`<div class="compact-meta">${details.join(" · ")}</div>`}
    </div>`}
  </div>`;
}

// A compaction in flight: the same divider in mint with a stopwatch. m:ss on tabular
// digits keeps the label's width fixed while it ticks (no reflow); no animation — the
// ticking time is the liveness. `since` (epoch ms) absent → no time yet.
function CompactingRow({ since }) {
  useTick(since != null);
  const secs = since != null ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : null;
  const time = secs != null ? ` · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "";
  return html`<div class="compact-row live">
    <span class="compact-rule"></span>
    <span class="compact-label">↻ compacting${time}</span>
    <span class="compact-rule"></span>
  </div>`;
}

// The turn-level working indicator. Only rendered when no live tool chip is up (a chip
// with a pulsing dot IS the working indicator — two at once said the same thing twice);
// this covers the thinking/writing stretches between tool calls. Elapsed counts from
// lastPromptAt — the prompt that started the turn — so a glance answers "quick reply or
// long haul?". A compaction shows CompactingRow instead: lastPromptAt predates it.
function Working({ since }) {
  const start = since ? Date.parse(since) : NaN;
  useTick(!isNaN(start));
  const elapsed = isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
  // Dots go last so their animation never pushes the elapsed time sideways.
  return html`<div class="typing">
    working${elapsed && html`<span class="elapsed"> · ${elapsed}</span>`}<span class="dots"></span>
  </div>`;
}

// Tag inside an optimistic bubble that appears only after the send has lingered — on the
// happy path the bubble retires into the real turn within a second or two and the tag
// never shows; past the delay it disambiguates "slow to land" from "already landed".
function SendingTag({ since }) {
  const [on, set] = useState(false);
  const proto = PROTO_VARIANT.value !== "0" && since; // PROTOTYPE: 1.5s, then ticking from 12s
  useEffect(() => {
    const id = setTimeout(() => set(true), proto ? Math.max(0, since + PROTO_QUIET_MS - Date.now()) : 5000);
    return () => clearTimeout(id);
  }, [proto]);
  useTick(proto && on);
  if (!on) return null;
  if (!proto) return html`<div class="queuedtag">sending…</div>`;
  const s = Math.floor((Date.now() - since) / 1000);
  return html`<div class="queuedtag">sending${s >= (PROTO_VARIANT.value === "F" ? 10 : PROTO_OFFLINE_MS / 1000) ? ` · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : ""}</div>`;
}

function RunningTag({ since }) {
  useTick(true);
  return html`<div class="queuedtag"><span class="livedot">⦿</span> running · ${fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000)))}</div>`;
}

// --- Dictation (ADR 37, docs/portkey.md § Dictation) ---
// One mic stream for the page's life: iOS asks permission once per app launch and a
// stopped stream re-prompts sooner. The button spins (grey) only while that stream is being
// (re)acquired — nothing records then — and red from the moment the recorder starts.
const mic = { stream: null };
const DICTATION_ATTEMPTS = 3;
// Rare on-device failures the host can't see land in the bridge log (`dictation-trace:`);
// `ms` counts from the take's tap.
let dtraceT0 = 0;
function dtrace(step, extra = {}) {
  const body = JSON.stringify({ step, ms: Math.round(performance.now() - dtraceT0), ...extra });
  fetch("/dictation/trace", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
}
// Don't gate recording on an AnalyserNode "is audio flowing" check: in the iOS PWA it read
// pure silence for 8s while MediaRecorder captured every word (counted aloud: 1–18 all
// transcribed, detector fired on its timeout at "fifteen").
// A Bluetooth earbud mic records narrowband call audio that transcribes badly, so the
// built-in mic is used whenever the device lists one. Labels only exist once mic permission
// is granted, so the first take may acquire the default and then switch.
const MIC_AUDIO = { echoCancellation: true, noiseSuppression: true };
const BUILT_IN_MIC = /iphone|ipad|built-in|internal/i;
async function ensureMic() {
  let track = mic.stream && mic.stream.getAudioTracks()[0];
  // iOS can mute the kept stream (seen after the app sat in the background) and leave it
  // muted: still "live", no orange mic dot, and it records silence until the app restarts.
  // Only a fresh getUserMedia gets the mic back.
  if (!track || track.readyState !== "live" || track.muted) {
    if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
    mic.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_AUDIO });
    track = mic.stream.getAudioTracks()[0];
    if (track.muted) throw new Error("another app is using it");
  }
  const inputs = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === "audioinput");
  const builtIn = inputs.find((d) => BUILT_IN_MIC.test(d.label));
  if (!builtIn || track.getSettings().deviceId === builtIn.deviceId) return;
  try {
    const switched = await navigator.mediaDevices.getUserMedia({ audio: { ...MIC_AUDIO, deviceId: { exact: builtIn.deviceId } } });
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.stream = switched;
  } catch (err) {
    dtrace("mic-switch-failed", { error: String(err && err.message) }); // keep the working stream
  }
}
// The take's voice level (0–1), drawn as the composer button's ring. Display only, never a
// gate (the analyser above read silence while the recorder heard every word).
const micLevel = signal(0);
const meter = { ctx: null, state: "" };
// A fresh AudioContext per take, made and resumed in the tap before it awaits the mic (iOS
// runs one only from a gesture). One kept for the page's life went on reading "running" while
// its analyser got zeros, in streaks of takes until a reload: peak 0 on 42 of 82 takes.
function unlockMeter() {
  try {
    if (meter.ctx) meter.ctx.close().catch(() => {});
    meter.ctx = new AudioContext();
    meter.ctx.resume().catch(() => {});
  } catch {
    meter.ctx = null;
  }
}
/** Starts driving `micLevel` from `stream`; the returned stop() gives the take's peak level. */
function startMeter(stream) {
  try {
    const src = meter.ctx.createMediaStreamSource(stream);
    const an = meter.ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let raf = 0;
    let level = 0;
    let peak = 0;
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const db = 10 * Math.log10(sum / buf.length + 1e-12);
      const target = Math.min(1, Math.max(0, (db + 60) / 45)); // -60 dBFS reads silent, -15 full
      level += (target - level) * (target > level ? 0.5 : 0.12); // quick rise, slow fall
      peak = Math.max(peak, target);
      micLevel.value = level;
      raf = requestAnimationFrame(tick);
    };
    tick();
    const ctx = meter.ctx;
    return () => {
      cancelAnimationFrame(raf);
      src.disconnect();
      meter.state = ctx.state; // what the context claimed while it heard nothing
      ctx.close().catch(() => {});
      micLevel.value = 0;
      return peak;
    };
  } catch (err) {
    dtrace("meter-error", { error: String(err && err.message) });
    return () => null;
  }
}
// A live mic doesn't hold off iOS auto-lock — only touches do — so a hands-off take hit the
// lock mid-sentence. Requested inside the tap (before any await), released when the take ends;
// iOS drops it on its own when the app is hidden, which finishes the take anyway.
function holdScreenAwake() {
  const lock = navigator.wakeLock
    ? navigator.wakeLock.request("screen").catch((err) => (dtrace("wake-lock-failed", { error: String(err && err.message) }), null))
    : (dtrace("wake-lock-failed", { error: "unsupported" }), Promise.resolve(null));
  return () => lock.then((l) => l && l.release().catch(() => {}));
}
function startRecorder() {
  const mimeType = ["audio/mp4", "audio/webm;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  const rec = new MediaRecorder(mic.stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  rec.start(1000); // timesliced: an un-sliced Safari WebM recording once kept only its 5-byte tail
  return {
    mimeType: rec.mimeType || mimeType,
    // Never wait on `onstop` alone: if Safari doesn't fire it, the chunks already
    // delivered (one per second) are the recording.
    stop: () =>
      new Promise((resolve) => {
        let done = false;
        const finish = (why) => {
          if (done) return;
          done = true;
          resolve({ blob: new Blob(chunks, { type: rec.mimeType || mimeType }), why, chunks: chunks.length, state: rec.state });
        };
        rec.onstop = () => finish("onstop");
        setTimeout(() => finish("timeout"), 1500);
        try {
          rec.stop();
        } catch (err) {
          finish(`threw:${err && err.message}`);
        }
      }),
  };
}
// The word swaps cleanup made ("myatron → Maestro"), ignoring punctuation/case-only edits
// and restructuring — dropped fillers and spoken list markers ("Number one is → 1.") would
// otherwise flash after nearly every dictation.
function wordChanges(a, b) {
  const x = a.split(/\s+/).filter(Boolean);
  const y = b.split(/\s+/).filter(Boolean);
  const L = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const out = [];
  let del = [];
  let ins = [];
  const flush = () => {
    if (del.length && del.length <= 4 && /\p{L}/u.test(ins.join(" ")) && norm(del.join(" ")) !== norm(ins.join(" "))) out.push(`${del.join(" ")} → ${ins.join(" ")}`);
    del = [];
    ins = [];
  };
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      flush();
      i++;
      j++;
    } else if (j < y.length && (i === x.length || L[i][j + 1] >= L[i + 1][j])) ins.push(y[j++]);
    else del.push(x[i++]);
  }
  flush();
  return out;
}

// --- Composer drafts ---------------------------------------------------------
// Per-session draft persisted to localStorage, so leaving the detail view (the
// composer unmounts), an app reload, or an iOS PWA eviction never loses typed-but-
// unsent text. Written from syncHasText — the one choke point every el.value
// mutation already calls — so sending (value → "") clears the entry for free.
// Best-effort: storage failures are swallowed. Bounded to the newest 20 sessions.
const DRAFTS_KEY = "claude0-drafts";
function readDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY)) || {};
  } catch {
    return {};
  }
}
function saveDraft(sid, text) {
  if (!sid) return;
  try {
    const drafts = readDrafts();
    if (text.trim()) drafts[sid] = { text, at: Date.now() };
    else delete drafts[sid];
    const ids = Object.keys(drafts).sort((a, b) => drafts[b].at - drafts[a].at);
    for (const id of ids.slice(20)) delete drafts[id];
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch {}
}

// Free-text composer — available in any state (TUI parity: the bridge sends keys to
// the pane regardless of status; Claude queues input while running, accepts it at the
// prompt). Sent text shows immediately as an optimistic bubble until the transcript
// catches up. Enter sends, Shift+Enter / the multiline keyboard inserts a newline.
function Composer({ disabled, status }) {
  const ref = useRef(null);
  const enterArmed = useRef(false); // true after a plain Enter — a second one submits
  const enterShift = useRef(false); // e.shiftKey of the latest Enter keydown
  const shiftRun = useRef(false); // inside a Shift+Enter run — suppress submit until a keystroke
  const pasteWasEmpty = useRef(false); // pre-paste field emptiness (input's e.data is null for pastes)
  const [hasText, setHasText] = useState(false); // drives the Stop⇄Send toggle; uncontrolled textarea
  const [replacesMac, setReplacesMac] = useState(false); // the composer's send would replace the Mac draft
  const stopArmed = useRef(false); // first Stop tap arms; a second within 3s fires (double-tap confirm)
  const disarmTimer = useRef(null);
  // Bash mode: a typed leading "!" flips the composer into command mode — the "!" lifts
  // out of the text into an in-field glyph, and the textarea remounts (keyed by mode)
  // with autocorrect/spellcheck off, since iOS only honors those attributes at focus
  // time. `bashRef` mirrors the state for the native listeners; `carryRef` hands the
  // draft text + focus across the remount (writing to the outgoing node would be lost).
  const [bashMode, setBashMode] = useState(false);
  const bashRef = useRef(false);
  const carryRef = useRef(null); // { text, focus, scrollY } | null — applied by the effect below
  const trampRef = useRef(null); // hidden focus-holder for the mode-flip remount (see flipBashMode)
  // "/" slash-command menu. Kept in a ref (not state) so the once-attached native
  // beforeinput/keydown listeners below never read stale values; `rerender` repaints.
  // front: opened from the composer button's "All skills" — a pick goes to the draft's front.
  const slash = useRef({ open: false, filtered: [], active: 0, front: false });
  const slashCache = useRef(new Map()); // sid → fetched command list (one fetch per session)
  const [, forceRender] = useState(0);
  const rerender = () => forceRender((n) => (n + 1) & 0xffff);
  const sid = selectedId.value; // read in render so the component re-subscribes on session switch
  // Dictation. The button face: "idle" | "warm" (acquiring the mic) | "rec" | "busy".
  // `dict` holds the take's state machine in a ref so async steps never read stale state:
  // phase "idle" → "arming" (acquiring the mic) → "recording" → "busy" (transcribing).
  const [dictFace, setDictFace] = useState("idle");
  const [cleaning, setCleaning] = useState(0); // cleanups in flight — the mic shows a peach ring
  const dict = useRef({ phase: "idle", sid: null, recorder: null, liveAt: 0, timer: null, stopMeter: null });
  const dictations = useRef([]); // { raw, final } inserted into this draft — logged on send
  function grow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }
  // The textarea is uncontrolled, so hasText must be resynced at EVERY site that mutates
  // el.value — onInput fires for keystrokes, but selectSlash() and the failed-send restore
  // assign el.value directly (no native input event). Call this at all of them. The same
  // every-mutation invariant makes it the one place the persisted draft stays current.
  function syncHasText() {
    const el = ref.current;
    setHasText(!!(el && el.value.trim()));
    syncReplacesMac();
    // In bash mode the "!" lives in the glyph, not the value — persist the full send
    // string so the draft survives a reload as the literal `!cmd` text.
    if (el) saveDraft(selectedId.value, bashRef.current && el.value ? "!" + el.value : el.value);
  }
  // Compared on the full send string (bash mode's "!" lives in the glyph, not the value).
  function syncReplacesMac() {
    const el = ref.current;
    const md = transcript.value && transcript.value.macDraft;
    const sendText = el ? (bashRef.current && el.value ? "!" + el.value : el.value) : "";
    setReplacesMac(!!(md && md.text && !md.shell && md.cuttable && replacesDraft(md.text, sendText)));
  }
  // Flip the composer's bash mode (remounting the keyed textarea). Two iOS traps live
  // here, both around the keyboard's above-keyboard pan of the page:
  // - scrollY: with the keyboard up iOS PANS the window so the dock sits above it, and
  //   a programmatic focus never re-applies that pan (only typing's caret-reveal does) —
  //   so capture the correct offset NOW, while the outgoing field still has it, and
  //   restore it after the swap.
  // - trampoline: if focus drops to <body> for the frame the swap takes, iOS releases
  //   the pan and re-applies it late — a visible vertical flicker. A hidden input inside
  //   the dock holds focus (same location → same pan) until the new field mounts.
  function flipBashMode(bang, text, focus) {
    bashRef.current = bang;
    carryRef.current = { text, focus, scrollY: window.scrollY };
    if (focus && trampRef.current) trampRef.current.focus({ preventScroll: true });
    setBashMode(bang);
  }
  function enterBash(carryText) {
    flipBashMode(true, carryText, true);
  }
  function exitBash({ text = "", focus = true } = {}) {
    flipBashMode(false, text, focus);
  }
  // Assign the textarea wholesale and resync everything derived from it (height,
  // Stop⇄Send toggle, persisted draft, bash mode). A text starting with "!" re-enters
  // bash mode — a bash draft is saved/restored as the full `!cmd` send string, and the
  // send string is identical either way, so the mode is purely presentational to restore.
  function setComposerText(text, opts = {}) {
    const bang = text.startsWith("!");
    // The mode flip remounts the keyed textarea, so the write must ride the carry
    // effect instead of landing on the outgoing node.
    if (bang !== bashRef.current) return flipBashMode(bang, bang ? text.slice(1) : text, !!opts.focus);
    const el = ref.current;
    if (!el) return;
    el.value = bang ? text.slice(1) : text;
    grow();
    syncHasText();
  }
  function disarmStop() {
    clearTimeout(disarmTimer.current);
    if (stopArmed.current) {
      stopArmed.current = false;
      rerender();
    }
  }
  // Double-tap Stop: first tap arms (relabels), a second within 3s interrupts. Unless
  // Claude's queue will auto-submit (below), firing sets an optimistic "ready" STATUS
  // OVERLAY so the button becomes Send this frame — the
  // overlay is applied over every incoming payload, so a snapshot computed pre-interrupt
  // can't flicker Stop back; it retires when the server shows non-running, or expires.
  // A bare POST (not action(), which would immediately refetch) sends the interrupt; the
  // server's reconciler pushes the real "ready" ~1.5-3s later.
  function onStop() {
    if (!stopArmed.current) {
      stopArmed.current = true;
      rerender();
      clearTimeout(disarmTimer.current);
      disarmTimer.current = setTimeout(disarmStop, 3000);
      return;
    }
    clearTimeout(disarmTimer.current);
    stopArmed.current = false;
    const id = selectedId.value;
    // With messages in Claude's input queue, Escape never reverts: the queue auto-submits
    // as the next prompt and the session keeps running (docs/pane-input.md § Interrupts).
    // Its record looks like a revert (or is off-branch entirely), so arm nothing. Our copy of
    // the queue lags a just-sent message, so its send's `queued` answer counts too until the
    // message lands — here if it already came back, else it disarms in `send()`.
    // The bridge's answer reads Claude's queue as it stood at the Escape, which our copy
    // lags in both directions (a dequeue at turn end too), so it corrects this guess below.
    const sentQueued = () => {
      const last = lastSentText.get(id);
      return !!last?.queued && pendingSends.value.some((p) => p.text === last.text);
    };
    const sentAtTap = sentQueued();
    const queued = transcript.value?.queuedPending?.length > 0 || sentAtTap;
    // Arm restore-on-interrupt: if the refetched transcript shows the last-sent message
    // fell off the active branch, it comes back into the composer (see interruptRestore).
    const arm = () => {
      setStatusOverlay(id, "ready");
      const lastText = lastSentText.get(id)?.text;
      if (!lastText) return;
      const after = lastSentText.get(id).after;
      interruptRestore.value = { sessionId: id, text: lastText, after, settleAt: Date.now() + 3000, until: Date.now() + 8000 };
      // Re-check at the grace mark: a prompt that never reached the JSONL changes no file,
      // so no push would arrive to resolve the restore before it expires.
      setTimeout(() => interruptRestore.value?.sessionId === id && refreshTranscript(), 3100);
    };
    if (!queued) arm();
    // Focus NOW, inside the tap gesture — iOS only raises the keyboard for a focus that
    // is gesture-driven, and the restore resolves ~2s too late to qualify (it may also be
    // armed late, on the bridge's answer). The prefill then lands in an already-focused
    // box. If the restore never fires, the raised keyboard is still where an interrupting
    // user is headed next.
    if (lastSentText.get(id)?.text && ref.current) ref.current.focus();
    const restore = (reason) => {
      flashError(`✗ ${reason}`);
      clearStatusOverlay(id); // failed → the true "running" resurfaces (Stop returns)
      interruptRestore.value = null; // the turn keeps running — nothing was handed back
    };
    fetch(`/sessions/${encodeURIComponent(id)}/interrupt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        if (d && d.ok === false) return restore(d.reason || "interrupt failed");
        if (typeof d?.queued !== "boolean") return; // no read of Claude's queue — keep the guess
        // A send confirmed queued before the tap was already in the file at the bridge's
        // read, so its "not queued" means Claude took it. One confirmed after may postdate it.
        const nowQueued = d.queued || (!sentAtTap && sentQueued());
        if (nowQueued === queued) return;
        if (!nowQueued) return arm();
        if (interruptRestore.value?.sessionId === id) interruptRestore.value = null;
        clearStatusOverlay(id); // the queue auto-submits — the session keeps running
      })
      .catch(() => restore(NO_RESPONSE));
  }
  function closeSlash() {
    if (!slash.current.open) return;
    slash.current.open = false;
    rerender();
  }
  async function loadSlashItems(id) {
    const cache = slashCache.current;
    if (cache.has(id)) return cache.get(id);
    try {
      const r = await fetch(`/sessions/${encodeURIComponent(id)}/skills`);
      const data = r.ok ? await r.json() : [];
      const list = Array.isArray(data) ? data : [];
      cache.set(id, list);
      return list;
    } catch {
      return []; // fetch failed → menu simply never opens; composer keeps working
    }
  }
  // Fires on every keystroke (post-mutation value). This is an autocomplete aid, not a
  // command gate: it opens whenever a "/" + token is being typed at the end of the field
  // and the "/" sits at the start or right after whitespace (so paths like src/foo never
  // trigger). Closes otherwise. Selecting a row only replaces that "/"-token (see selectSlash).
  async function onInput(e) {
    grow();
    syncHasText();
    disarmStop(); // typing cancels an armed Stop
    const el = ref.current;
    if (!el) return;
    // A "!" opening an empty draft enters bash mode — typed, or pasted as the whole
    // draft (`!cmd` into an empty field; pasteWasEmpty is stamped by beforeinput, since
    // this event's e.data is null for pastes). Never mid-draft: a "!" typed or pasted
    // into existing text keeps its literal meaning, matching the pane. The "!" lifts
    // out of the text into the in-field glyph; the send string is identical either way.
    if (!bashRef.current && el.value === "!" && e && e.inputType === "insertText" && e.data === "!") {
      enterBash("");
      return closeSlash();
    }
    if (!bashRef.current && e && e.inputType === "insertFromPaste" && pasteWasEmpty.current && el.value.startsWith("!")) {
      enterBash(el.value.slice(1));
      return closeSlash();
    }
    if (bashRef.current) return; // no slash menu inside a shell command ("ls /tmp")
    const m = el.value.match(/(?:^|\s)\/(\S*)$/);
    if (!m || !sid) return closeSlash();
    const items = await loadSlashItems(sid);
    const m2 = el.value.match(/(?:^|\s)\/(\S*)$/); // re-validate: value may have changed during the await
    if (!m2) return closeSlash();
    const token = m2[1].toLowerCase();
    const filtered = items.filter((c) => c.name.toLowerCase().includes(token));
    slash.current = { open: filtered.length > 0, filtered, active: 0, front: false };
    rerender();
  }
  function selectSlash(cmd) {
    const el = ref.current;
    if (!el || !cmd) return;
    // Autocomplete replaces only the "/"-token being typed (the trailing /\S* the menu
    // matched on), leaving any text before it intact — e.g. "use /som" → "use /some-skill ".
    // /model and /effort are intercepted into a native selection sheet instead of being sent
    // as text — the sheet drives the arg-form change and reports Claude's confirmation.
    if (cmd.name === "model" || cmd.name === "effort") {
      if (!slash.current.front) el.value = el.value.replace(/\/\S*$/, ""); // All skills: no typed token to drop
      grow();
      syncHasText();
      slash.current.open = false;
      configSheet.value = true;
      rerender();
      return;
    }
    if (slash.current.front) return insertSkill("/" + cmd.name);
    el.value = el.value.replace(/\/\S*$/, "/" + cmd.name + " "); // trailing space closes Claude's own native / menu in-pane
    grow();
    syncHasText();
    el.focus();
    slash.current.open = false;
    rerender();
  }
  // Picked from the composer button's Attach. Choosing a file leaves bash mode (a shell
  // command takes no attachments); the typed command stays as message text.
  function onFiles(files) {
    if (bashRef.current) leaveBashKeepingText();
    addFiles(files);
  }
  // A copied image arrives as a clipboard file. Text paste keeps the browser default, and so
  // does a mixed clipboard (e.g. an image copied off a web page also carries text).
  function onPaste(e) {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    addFiles(files);
  }
  // Images are downscaled and sent as images (Claude sees them); anything else — or an image
  // the browser can't decode — goes up as a file whose path rides in the message.
  async function addFiles(files) {
    const added = [];
    for (const f of files) {
      // downscale hands back the original when the browser can't decode it (an SVG, say):
      // that goes as a file, since the bridge takes only the image types it knows.
      const blob = f.type.startsWith("image/") ? await downscale(f) : f;
      if (blob !== f) {
        added.push({ kind: "image", blob, url: URL.createObjectURL(blob), name: f.name });
        continue;
      }
      if (f.size > MAX_FILE_BYTES) {
        flashError(`✗ ${f.name || "file"} is over 30MB`);
        continue;
      }
      added.push({ kind: "file", blob: f, url: URL.createObjectURL(f), name: f.name || "file" });
    }
    if (added.length) attachments.value = [...attachments.value, ...added];
  }
  // Leave bash mode with the typed command kept as plain message text.
  function leaveBashKeepingText() {
    const el = ref.current;
    exitBash({ text: el ? el.value : "", focus: !!el && document.activeElement === el });
  }
  // A skill from the composer button: to the draft's front, never sent (withSkill).
  function insertSkill(name) {
    const el = ref.current;
    if (!el) return;
    closeSlash();
    setComposerText(withSkill(el.value, name), { focus: document.activeElement === el });
  }
  async function openAllSkills() {
    if (!sid) return;
    const items = await loadSlashItems(sid);
    slash.current = { open: items.length > 0, filtered: items, active: 0, front: true };
    rerender();
  }
  // A touch outside the menu and the textarea closes it: an All skills menu has no typed
  // token whose deletion would, and touch devices have no Escape.
  useEffect(() => {
    if (!slash.current.open) return;
    const onDown = (e) => !(e.target.closest && e.target.closest(".slash-menu, .composer textarea")) && closeSlash();
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [slash.current.open]);
  // Empties text, attachments and bash mode; the notice's Undo puts all three back.
  function clearDraft() {
    const el = ref.current;
    if (!el) return;
    const saved = { text: bashRef.current ? "!" + el.value : el.value, items: attachments.value, dictated: dictations.current };
    let undone = false;
    attachments.value = [];
    dictations.current = [];
    closeSlash();
    setComposerText("");
    flashNotice("Cleared", () => {
      undone = true;
      if (selectedId.value !== sid) return;
      attachments.value = [...saved.items, ...attachments.value];
      dictations.current = saved.dictated;
      setComposerText(saved.text);
    });
    setTimeout(() => !undone && saved.items.forEach((a) => URL.revokeObjectURL(a.url)), 5500);
  }
  // A tap on the composer button. Dictating from bash mode leaves it: spoken prose would
  // otherwise run as a shell command.
  function dictateTap() {
    if (bashRef.current && dict.current.phase === "idle") leaveBashKeepingText();
    micTap();
  }
  function removeAttachment(url) {
    attachments.value = attachments.value.filter((a) => a.url !== url);
    URL.revokeObjectURL(url);
  }
  // Mic tap: starts recording, the next tap stops it, transcribes and inserts at the caret.
  // A click (not pointer events) so a hardware keyboard's Space/Enter and VoiceOver work too.
  async function micTap() {
    const d = dict.current;
    if (d.phase === "idle") dtraceT0 = performance.now();
    if (d.phase === "recording") return finishDictation();
    if (d.phase !== "idle") return; // still acquiring the mic, or transcribing
    unlockMeter();
    d.releaseWake = holdScreenAwake();
    d.phase = "arming";
    d.sid = selectedId.value; // the take belongs to the session it was started in
    const warm = setTimeout(() => setDictFace("warm"), 150); // only if acquiring the mic takes a moment
    try {
      await ensureMic();
    } catch (err) {
      d.releaseWake();
      d.phase = "idle";
      setDictFace("idle");
      dtrace("mic-error", { error: String(err && err.message) });
      return flashError(`✗ mic unavailable: ${err.message || err}`);
    } finally {
      clearTimeout(warm);
    }
    if (d.phase !== "arming") return d.releaseWake(); // the thread was left while the mic was starting
    const track = mic.stream.getAudioTracks()[0];
    // A call, Siri or the OS taking the mic ends or mutes the track: transcribe what was
    // captured rather than show red over a mic that hears nothing.
    track.onended = track.onmute = () => {
      if (dict.current.phase === "recording") finishDictation();
    };
    d.recorder = startRecorder();
    d.stopMeter = startMeter(mic.stream);
    d.phase = "recording";
    d.liveAt = performance.now();
    setDictFace("rec");
    d.timer = setInterval(rerender, 250); // the face shows elapsed seconds
  }
  function stopDictationTimer() {
    const d = dict.current;
    clearInterval(d.timer);
    d.timer = null;
    // A take the meter heard nothing of: a dead analyser, or a muted or wrong mic.
    if (d.stopMeter && d.stopMeter() === 0) dtrace("meter-silent", { ctx: meter.state });
    d.stopMeter = null;
    d.releaseWake();
  }
  async function finishDictation() {
    const d = dict.current;
    d.phase = "busy";
    stopDictationTimer();
    setDictFace("busy");
    const spokeMs = d.liveAt ? performance.now() - d.liveAt : 0;
    const { blob, why, chunks, state } = await d.recorder.stop();
    d.recorder = null;
    const forSid = d.sid;
    const done = () => {
      d.phase = "idle";
      setDictFace("idle");
    };
    if (spokeMs < 500) {
      done();
      return flashNotice("Too short — nothing recorded");
    }
    if (blob.size < 1024) {
      done();
      dtrace("empty-recording", { bytes: blob.size, type: blob.type, why, chunks, state, spokeMs: Math.round(spokeMs) });
      return flashError("✗ the recording came out empty");
    }
    const fd = new FormData();
    fd.append("audio", blob, "dictation");
    fd.append("mic", (mic.stream && mic.stream.getAudioTracks()[0].label) || "");
    let res;
    // A dropped connection or a failed upstream call is retried with the same recording, so
    // a network blip never means saying it all again. A 4xx (no audio, bad id) is final.
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(forSid)}/dictate`, { method: "POST", body: fd, signal: AbortSignal.timeout(60_000) });
        status = r.status;
        res = await r.json().catch(() => ({ ok: false, reason: String(r.status) }));
      } catch (err) {
        res = { ok: false, reason: err.name === "TimeoutError" ? "transcribe-failed" : NO_RESPONSE };
      }
      if (res.ok || (status >= 400 && status < 500) || attempt === DICTATION_ATTEMPTS) break;
      dtrace("retry", { attempt, status, reason: res.reason });
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
    done(); // the mic is free again while cleanup runs
    if (!res.ok) return flashError(`✗ ${reasonText(res, "")}`);
    if (!res.text) return flashNotice("Heard nothing — check the mic and try again");
    // Typing "!" mid-take turned the box into a bash command; prose there would run as one.
    if (bashRef.current && selectedId.value === forSid) return flashError("✗ dictation not inserted: the composer is in bash mode");
    const entry = { id: res.id, raw: res.text, final: res.text };
    if (!insertDictation(forSid, res.text)) return flashNotice("Dictation saved to the draft of the session you dictated in");
    dictations.current.push(entry);
    if (res.id) cleanDictation(forSid, res.id, entry);
  }
  // Append to the end of the box, spaced from what's there — never at the caret, which a
  // tap mid-message leaves behind and which put dictations mid-message. If the user
  // switched sessions mid-transcription, append to the dictating session's saved draft.
  function insertDictation(forSid, text) {
    const el = ref.current;
    if (selectedId.value !== forSid || !el) {
      const prev = (readDrafts()[forSid] || {}).text || "";
      saveDraft(forSid, prev ? `${prev.replace(/\s+$/, "")} ${text}` : text);
      return false;
    }
    const before = el.value;
    el.value = before + (before && !/\s$/.test(before) ? " " : "") + text;
    el.setSelectionRange(el.value.length, el.value.length);
    grow();
    syncHasText();
    return true;
  }
  // Swap the raw transcript for the cleaned text — only while it's still in the box exactly
  // as inserted, so an edit made during the cleanup always wins. Every outcome flashes, so
  // "finished, nothing to fix" never looks like "still running".
  async function cleanDictation(forSid, id, entry) {
    let res;
    setCleaning((n) => n + 1);
    try {
      const r = await fetch(`/dictation/${encodeURIComponent(id)}/clean`, { method: "POST", signal: AbortSignal.timeout(45_000) });
      res = await r.json();
    } catch {
      res = null; // the raw transcript stays — cleanup is an improvement, not a requirement
    } finally {
      setCleaning((n) => n - 1);
    }
    const el = ref.current;
    // Sent already, or dictated into another session's draft: nothing here to report on.
    if (!dictations.current.includes(entry) || selectedId.value !== forSid || !el) return;
    if (!res || !res.ok || !res.text) return flashNotice("Cleanup failed — kept as dictated");
    if (res.guarded) return flashNotice("Cleanup dropped words — kept as dictated");
    if (res.text === entry.raw) return flashNotice("✓ Cleanup: nothing to fix");
    const at = el.value.indexOf(entry.raw);
    if (at < 0 || el.value.indexOf(entry.raw, at + 1) >= 0) return flashNotice("Cleanup not applied — the text was edited");
    // Keep the caret where the user is: past the dictation it shifts by the length change,
    // inside it lands at the cleaned text's end, before it stays put.
    const rawEnd = at + entry.raw.length;
    const shift = (p) => (p >= rawEnd ? p + res.text.length - entry.raw.length : p > at ? at + res.text.length : p);
    const [selStart, selEnd] = [el.selectionStart, el.selectionEnd];
    el.value = el.value.slice(0, at) + res.text + el.value.slice(rawEnd);
    if (document.activeElement === el) el.setSelectionRange(shift(selStart), shift(selEnd));
    entry.final = res.text;
    grow();
    syncHasText();
    const changes = wordChanges(entry.raw, res.text);
    flashNotice(changes.length ? `Fixed: ${changes.slice(0, 3).join(", ")}${changes.length > 3 ? ` (+${changes.length - 3})` : ""}` : "✓ Cleanup: punctuation and layout");
  }
  // Fire-and-forget: what dictation inserted vs what was finally sent (tuning signal).
  function logDictations(forSid, sent, list) {
    if (!list.length) return;
    fetch("/dictation/outcome", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: forSid, dictations: list, sent }),
    }).catch(() => {});
  }
  async function send() {
    const el = ref.current;
    if (!el) return;
    // Bash mode sends the full `!cmd` string (the glyph's "!" re-attached, command
    // trimmed so the optimistic bubble matches the folded turn's trimmed command) — the
    // pane enters shell mode from the literal text, exactly as if typed there. A bare
    // "!" with no command is nothing to send.
    const text = bashRef.current ? "!" + el.value.trim() : el.value;
    const items = attachments.value;
    if ((bashRef.current ? !el.value.trim() : !text.trim()) && items.length === 0) return;
    const sid = selectedId.value;
    const dictated = dictations.current;
    dictations.current = [];
    el.value = "";
    grow();
    syncHasText();
    closeSlash(); // a programmatic clear fires no input event, so onInput can't close it
    el.blur(); // drop focus so the soft keyboard dismisses on submit
    // Exit bash mode after dispatch; no refocus — the blur above dismissed the keyboard.
    if (bashRef.current) exitBash({ focus: false });
    // Optimistic status: a delivered message means the turn is (about to be) running —
    // don't wait for the server's recompute to say so. Retires on confirmation/expiry.
    setStatusOverlay(sid, "running");
    const after = newestTurnAt(transcript.value?.turns);
    if (items.length === 0) {
      const entry = { text, after, sentAt: Date.now() };
      if (text.trim().startsWith("!")) sentBangs.add(text.trim().slice(1).trim());
      sendOrder.set(bangKey(text), Date.now());
      pendingSends.value = [...pendingSends.value, entry];
      lastSentText.set(sid, { text, after, queued: false }); // restore-on-interrupt candidate
      const ok = await action(`/sessions/${encodeURIComponent(sid)}/message`, { text }, { pushed: true });
      if (ok) entry.ackMs = Date.now() - entry.sentAt; // the bridge typed it — read by sendWait on retire
      if (ok) pendingSends.value = [...pendingSends.value]; // PROTOTYPE: repaint the bubble as delivered
      // Claude queued it, so a Stop tapped meanwhile auto-submitted it: nothing comes back,
      // and the session is still running.
      const ir = interruptRestore.value;
      if (ok?.queued && lastSentText.get(sid)?.text === text) lastSentText.set(sid, { text, after, queued: true });
      if (ok?.queued && ir?.sessionId === sid && ir.text === text) {
        interruptRestore.value = null;
        clearStatusOverlay(sid);
      }
      const command = text.trim().startsWith("!") || isSlashCommand(text);
      if (ok && (ok.queued || command) && pendingSends.value.includes(entry)) {
        const delivered = { queued: !!ok.queued, ...(command && { deliveredAt: Date.now() }) };
        pendingSends.value = pendingSends.value.map((p) => (p === entry ? { ...p, ...delivered } : p));
      }
      if (ok) logDictations(sid, text, dictated);
      if (!ok) {
        clearStatusOverlay(sid); // never reached the pane — no turn is starting
        pendingSends.value = pendingSends.value.filter((p) => p !== entry);
        lastSentText.delete(sid); // never reached the pane — an interrupt can't hand it back
        // Restore so nothing is silently lost (mirrors the image path below). If the user
        // navigated away mid-await the box belongs to another session (or is unmounted) —
        // persist under the sending session instead so the draft is waiting on return.
        if (selectedId.value === sid) setComposerText(text);
        else saveDraft(sid, text);
      }
      return;
    }
    // Attachment send: multipart upload + an optimistic bubble (thumbnails, file names,
    // caption) that the transcript refresh retires once the real turn lands.
    const fd = new FormData();
    fd.append("text", text);
    const images = items.filter((it) => it.kind === "image");
    const files = items.filter((it) => it.kind === "file");
    images.forEach((it, i) => fd.append("image", it.blob, `image${i}.jpg`));
    files.forEach((it) => fd.append("file", it.blob, it.name));
    const entry = { text, urls: images.map((it) => it.url), files: files.map((it) => it.name), after };
    pendingImageSends.value = [...pendingImageSends.value, entry];
    attachments.value = [];
    // Files go up at full size: a slow upload must not time out after the bridge has typed
    // the message, or the restored draft invites a second, duplicate send.
    const ok = await actionForm(`/sessions/${encodeURIComponent(sid)}/message`, fd, files.length ? AbortSignal.timeout(FILE_SEND_TIMEOUT_MS) : undefined);
    if (ok) logDictations(sid, text, dictated);
    if (!ok) {
      clearStatusOverlay(sid); // never reached the pane — no turn is starting
      // Restore so nothing is silently lost; keep the URLs alive for the retry.
      pendingImageSends.value = pendingImageSends.value.filter((e) => e !== entry);
      attachments.value = items;
      if (selectedId.value === sid) setComposerText(text);
      else saveDraft(sid, text);
    }
  }
  // Enter handling via NATIVE listeners (not Preact props) so the binding is unambiguous on
  // iOS. We act on `beforeinput` (inputType insertLineBreak/Paragraph) — the reliable Return
  // signal across iOS soft keyboards and hardware keyboards.
  //
  // Shift is read from the Enter keydown's e.shiftKey (requires autocapitalize="none", else
  // iOS autocapitalize spuriously sets it true on the Enter right after a newline). BUT iOS
  // only honors a HELD Shift for the FIRST Enter — it drops the modifier afterward, so a
  // held Shift+Enter ×N reports shiftKey:true once then false. We can't detect those later
  // Enters as shifted. So instead: a Shift+Enter starts a "shift run" (shiftRun) that treats
  // every following Enter as a newline (never submit) until a real keystroke ends the run.
  // Consequence: to submit right after a Shift+Enter without typing, use the Send button.
  //
  // Plain Enter (no shift run) inserts a newline and arms; a second consecutive plain Enter
  // submits (stripping that newline). Never submits an empty message.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onKeyDown = (e) => {
      const s = slash.current;
      if (s.open && s.filtered.length) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          s.active = Math.min(s.active + 1, s.filtered.length - 1);
          return rerender();
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          s.active = Math.max(s.active - 1, 0);
          return rerender();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          return closeSlash();
        }
      }
      if (e.key === "Enter") enterShift.current = e.shiftKey; // fires before beforeinput
      // Backspace on an empty bash field deletes the glyph — i.e. leaves bash mode.
      if (bashRef.current && e.key === "Backspace" && el.value === "") {
        e.preventDefault();
        exitBash();
      }
    };
    const onBeforeInput = (e) => {
      // Pre-mutation snapshot for onInput's paste-into-empty bash-mode check.
      if (e.inputType === "insertFromPaste") pasteWasEmpty.current = el.value === "";
      // Slash menu open: Enter picks the highlighted row instead of newline/submit. Reset the
      // Enter state machine so no stale arm/run leaks across the menu.
      const s = slash.current;
      if (s.open && s.filtered.length && (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph")) {
        e.preventDefault();
        enterArmed.current = false;
        shiftRun.current = false;
        selectSlash(s.filtered[s.active]);
        return;
      }
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") {
        shiftRun.current = false; // a real keystroke (typing/delete) ends the shift run...
        enterArmed.current = false; // ...and breaks the double-Enter run
        return;
      }
      if (enterShift.current || shiftRun.current) {
        // A genuine Shift+Enter, or a held-Shift continuation iOS stripped the modifier from:
        // newline, never submit.
        shiftRun.current = true;
        enterArmed.current = false;
        return;
      }
      if (enterArmed.current && el.value.trim() !== "") {
        enterArmed.current = false;
        e.preventDefault(); // cancel the second newline
        el.value = el.value.replace(/\n$/, ""); // drop the newline the first Enter added
        send();
      } else {
        enterArmed.current = true;
      }
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("beforeinput", onBeforeInput);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("beforeinput", onBeforeInput);
    };
  }, [bashMode]); // the mode flip remounts the keyed textarea — re-bind to the new node
  useEffect(() => {
    closeSlash();
    disarmStop();
  }, [sid]); // reset the menu + any armed Stop on session switch
  useEffect(() => {
    // A turn leaving "running" (the interrupt overlay, or the turn just ending):
    // disarm so Stop never carries a stale arm into the next turn.
    if (status !== "running") disarmStop();
  }, [status]);
  useEffect(() => () => clearTimeout(disarmTimer.current), []); // clear the disarm timer on unmount
  // Apply the carried draft after a bash-mode flip: the keyed textarea was just recreated
  // (iOS only honors autocorrect/spellcheck attributes at focus time, hence the remount),
  // so text, caret and focus land on the NEW node here.
  useEffect(() => {
    const c = carryRef.current;
    if (!c) return;
    carryRef.current = null;
    const el = ref.current;
    if (!el) return;
    el.value = c.text;
    grow();
    syncHasText();
    if (c.focus) {
      // Restore the keyboard pan captured at flip time (see enterBash): programmatic
      // focus doesn't trigger iOS's caret-reveal pan, so without this the page sits
      // shifted down with the composer under the keyboard until the next keystroke.
      // Repeated because iOS applies its own (wrong) adjustment after focus returns.
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
      const restore = () => window.scrollTo(0, c.scrollY || 0);
      restore();
      requestAnimationFrame(restore);
      setTimeout(restore, 120);
    }
  }, [bashMode]);
  // Load the persisted draft when the composer (re)appears for a session — mount after
  // navigating back from the list, an app reload, or a PWA eviction. On an in-place
  // switch (notification tap, fork open) the outgoing session's text is already saved
  // under its own key by syncHasText, so the box is handed to the new session wholesale:
  // leftover text is replaced rather than carried over, where the next keystroke would
  // persist it under the wrong session's draft. The prefill effect below runs after and
  // keeps precedence (a rewind's text overwrites; keepDraft yields — a draft stored for
  // this session IS the draft restore-on-interrupt must yield to).
  useEffect(() => {
    // A bash-mode draft round-trips: saved as the full `!cmd` send string, and
    // setComposerText re-enters bash mode for any `!`-leading text.
    const d = readDrafts()[sid];
    setComposerText(d ? d.text : "");
    dictations.current = []; // they belonged to the outgoing session's draft
  }, [sid]);
  // Leaving the thread or backgrounding the app mid-recording finishes the take; its text
  // lands in that session's saved draft if the thread is gone. A mic still starting is
  // abandoned (micTap checks the phase after acquiring).
  useEffect(() => {
    const onHide = () => document.hidden && dict.current.phase === "recording" && finishDictation();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      const d = dict.current;
      if (d.phase === "recording") finishDictation();
      else if (d.phase === "arming") d.phase = "idle";
    };
  }, []);
  // One-shot autofill after a rewind: drop the rewound message back into the box (TUI parity).
  // Guarded on sessionId so a stale prefill never lands in the wrong session's composer; the
  // steady-state/mount re-fire (value null) is a no-op.
  useEffect(() => {
    const p = composerPrefill.value;
    if (!p || p.sessionId !== sid) return;
    const el = ref.current;
    // keepDraft (restore-on-interrupt): the fill yields to anything already typed — the
    // user may have started the replacement message before the restore resolved.
    if (el && !(p.keepDraft && el.value.trim())) {
      // An empty prefill ("Chat about this") exists only to focus the box and raise the
      // keyboard — writing the "" would wipe whatever is typed and delete the saved draft.
      // focus:true covers the bash-mode case, where the write rides the remount carry
      // and the el.focus() below would land on the outgoing node.
      if (p.text) setComposerText(p.text, { focus: true });
      el.focus();
    }
    composerPrefill.value = null;
  }, [composerPrefill.value]);
  const macDraft = transcript.value && transcript.value.macDraft;
  // A refreshed Mac draft re-decides "replaces" against what's already typed.
  useEffect(syncReplacesMac, [macDraft && macDraft.text, macDraft && macDraft.shell, macDraft && macDraft.cuttable]);
  const protoPlaceholder = useProtoPlaceholder(); // PROTOTYPE
  return html`
    <div class="composerwrap">
      <input ref=${trampRef} class="focustramp" tabindex="-1" aria-hidden="true" autocapitalize="none" autocorrect="off" />
      ${slash.current.open &&
      html`<div class="slash-menu">
        ${slash.current.filtered.map(
          (c, i) => html`<div
            class=${"slash-item" + (i === slash.current.active ? " active" : "")}
            key=${c.source + ":" + c.name}
            onClick=${() => selectSlash(c)}
          >
            <span class="slash-name">/${c.name}</span>
            ${c.description && html`<span class="slash-desc">${c.description}</span>`}
          </div>`,
        )}
      </div>`}
      <${MacDraftNote}
        draft=${macDraft}
        replaces=${replacesMac}
        onUse=${hasText ? null : () => {
          setComposerText(macDraft.text);
          if (ref.current) ref.current.focus();
        }}
      />
      ${attachments.value.length > 0 &&
      html`<div class="thumbs">
        ${attachments.value.map((a) =>
          a.kind === "file"
            ? html`<div class="thumb filechip" key=${a.url}>
                <span class="fileext">${(a.name.includes(".") ? a.name.split(".").pop() : "file").slice(0, 4)}</span>
                <span class="filename">${a.name}</span>
                <button class="thumbx" onClick=${() => removeAttachment(a.url)} aria-label="Remove">×</button>
              </div>`
            : html`<div class="thumb" key=${a.url}>
                <img src=${a.url} alt="" onClick=${() => (lightbox.value = a.url)} />
                <button class="thumbx" onClick=${() => removeAttachment(a.url)} aria-label="Remove">×</button>
              </div>`,
        )}
      </div>`}
      <div class="composer">
        <${ComposerButton}
          face=${dictFace}
          cleaning=${cleaning > 0}
          recLabel=${dictFace === "rec" ? `${Math.floor((performance.now() - dict.current.liveAt) / 1000)}s` : ""}
          canDictate=${dictationAvailable.value}
          disabled=${disabled}
          canClear=${hasText || attachments.value.length > 0 || bashMode}
          pins=${skillPins.value}
          onDictate=${dictateTap}
          onClear=${clearDraft}
          onSkill=${insertSkill}
          onAllSkills=${openAllSkills}
          onFiles=${onFiles}
        />
        ${bashMode
          ? html`<div class="bashfield" key="bash">
              <span class="bangglyph" onClick=${() => exitBash()} aria-label="Leave bash mode">!</span>
              <textarea
                ref=${ref}
                rows="1"
                placeholder="command…"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                autocomplete="off"
                disabled=${disabled}
                onInput=${onInput}
              ></textarea>
            </div>`
          : html`<textarea
              key="plain"
              ref=${ref}
              rows="1"
              placeholder=${protoPlaceholder ?? "Message…"}
              autocapitalize="none"
              disabled=${disabled}
              onInput=${onInput}
              onPaste=${onPaste}
            ></textarea>`}
        ${!hasText && attachments.value.length === 0 && status === "running" && !disabled
          ? html`<button
              class=${"stop" + (stopArmed.current ? " armed" : "")}
              onClick=${onStop}
              aria-label=${stopArmed.current ? "Confirm stop" : "Stop Claude"}
            >
              ■
            </button>`
          : html`<button class="send" disabled=${disabled} onClick=${send} aria-label="Send">↑</button>`}
      </div>
    </div>
  `;
}

// The composer's one button (docs/portkey.md § Composer button). A tap dictates; a hold or
// a swipe up opens a menu you slide through and lift on: Clear, Attach, All skills, pinned
// skills. Lifting anywhere off a row cancels. With no dictation on the host a tap opens the
// menu instead, its rows tappable.
const CB_HOLD_MS = 260;
const CB_ICONS = {
  mic: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>`,
  clip: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9" />
  </svg>`,
  slash: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M15 4L9 20" /></svg>`,
};
function ComposerButton({ face, cleaning, recLabel, canDictate, disabled, canClear, pins, onDictate, onClear, onSkill, onAllSkills, onFiles }) {
  const [menu, setMenu] = useState(null); // null | "drag" (hold/swipe, lift picks) | "tap" (rows tappable)
  const [active, setActive] = useState(null); // the row under the finger
  const [muted, setMuted] = useState(false); // finger off the menu: lifting cancels
  const [armed, setArmed] = useState(null); // {x, y} — lifted on Attach, waiting for the picker's tap
  const wrapRef = useRef(null);
  // The voice-level ring reads --lvl, set straight on the element: a re-render per frame
  // would redraw the whole composer.
  useEffect(() => micLevel.subscribe((v) => wrapRef.current && wrapRef.current.style.setProperty("--lvl", v.toFixed(3))), []);
  const menuRef = useRef(null);
  const fileRef = useRef(null);
  const switchRef = useRef(null);
  const g = useRef(null); // the gesture in progress
  const live = face !== "idle"; // dictation in progress: a tap stops it, no menu
  const inert = disabled && !live;
  const center = () => {
    const r = wrapRef.current.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
  };
  // Inside the VISIBLE viewport: with the keyboard up iOS pans the page, and a menu anchored
  // above the button would run off the top. Rows tighten before the menu gives up its top.
  // While it pans, iOS reports visualViewport.offsetTop equal to the page scroll, so the
  // visible top in getBoundingClientRect's frame is pageTop - scrollY (as in index.html's
  // viewport diagnostics), and the fixed layer's own frame needn't be that one either.
  useLayoutEffect(() => {
    const m = menuRef.current;
    if (!m) return;
    const { r } = center();
    const layer = m.parentElement.getBoundingClientRect();
    const vv = window.visualViewport;
    const visTop = (vv ? vv.pageTop - window.scrollY : 0) + 8;
    m.classList.toggle("dense", m.offsetHeight > r.top - 10 - visTop);
    m.style.left = Math.max(6, r.left - 2) - layer.left + "px";
    m.style.top = Math.max(visTop, r.top - 10 - m.offsetHeight) - layer.top + "px";
  }, [menu]);
  const close = () => {
    setMenu(null);
    setActive(null);
    setMuted(false);
  };
  // The hidden switch ticks the haptic as a swipe up slides its thumb (a scripted click
  // never ticks on iOS — only a real switch moved by the finger). Re-arm it for the next swipe.
  const resetSwitch = () => setTimeout(() => switchRef.current && (switchRef.current.checked = false), 80);
  function open() {
    const s = g.current;
    if (!s || s.opened || live) return;
    s.opened = true;
    clearTimeout(s.timer);
    setMenu("drag");
  }
  function tap() {
    if (live || canDictate) return onDictate();
    setMenu("tap");
  }
  // x, y: where the finger lifted, in the fixed layer's frame (where the armed button goes).
  function fire(act, x, y) {
    if (act === "clear") onClear();
    // iOS opens a file picker only from a tap's user activation, and a drag never grants one.
    else if (act === "attach") setArmed({ x, y });
    else if (act === "all") onAllSkills();
    else onSkill(act);
  }
  // The menu's box and rows where they come to rest, ignoring the open animation's transform:
  // hit-testing the drawn rows (elementFromPoint) moved them under the finger, so a flick
  // lifted on /compact's spot within ~20ms of opening fired the row above it.
  function menuBox() {
    const m = menuRef.current;
    const layer = m.parentElement.getBoundingClientRect();
    const left = layer.left + m.offsetLeft;
    const top = layer.top + m.offsetTop;
    return { m, left, top, right: left + m.offsetWidth, bottom: top + m.offsetHeight };
  }
  function rowAt(x, y) {
    if (!menuRef.current) return null;
    const { m, left, top } = menuBox();
    for (const r of m.querySelectorAll("[data-act]:not(.off)")) {
      const rl = left + m.clientLeft + r.offsetLeft;
      const rt = top + m.clientTop + r.offsetTop;
      if (x >= rl && x < rl + r.offsetWidth && y >= rt && y < rt + r.offsetHeight) return r;
    }
    return null;
  }
  function onPointerDown(e) {
    e.preventDefault(); // keeps the textarea focused, so the keyboard stays up
    if (inert || menu === "tap") return;
    if (e.pointerType !== "touch") wrapRef.current.setPointerCapture(e.pointerId); // touch is captured implicitly
    g.current = { x0: e.clientX, y0: e.clientY, t0: performance.now(), type: e.pointerType, on: e.target.tagName, moved: false, opened: false };
    g.current.timer = setTimeout(open, CB_HOLD_MS);
  }
  function onPointerMove(e) {
    const s = g.current;
    if (!s) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (!s.moved && Math.hypot(dx, dy) > 10) s.moved = true;
    // Any drag with an upward component opens it without the wait: the rows sit up and to
    // the right, so a flick at a pin leans right, and a near-vertical rule left it to the hold.
    if (!s.opened && s.moved && dy < 0) open();
    if (!s.opened || !menuRef.current) return;
    const row = rowAt(e.clientX, e.clientY);
    setActive(row ? row.dataset.act : null);
    const m = menuBox();
    const near = e.clientX >= m.left - 16 && e.clientX <= m.right + 16 && e.clientY >= m.top - 16 && e.clientY <= m.bottom + 16;
    const c = center();
    setMuted(!row && !near && Math.hypot(e.clientX - c.x, e.clientY - c.y) >= 36);
  }
  function onPointerUp(e) {
    resetSwitch();
    const s = g.current;
    g.current = null;
    if (!s) return;
    clearTimeout(s.timer);
    if (!s.opened) return s.moved ? undefined : tap();
    const row = rowAt(e.clientX, e.clientY);
    close();
    if (!row) return;
    const layer = row.closest(".cblayer").getBoundingClientRect();
    fire(row.dataset.act, e.clientX - layer.left, e.clientY - layer.top);
  }
  function onPointerCancel() {
    resetSwitch();
    if (g.current) clearTimeout(g.current.timer);
    g.current = null;
    close();
  }
  // A drag menu closes only on its own gesture's pointerup/cancel, which reach .cbwrap through
  // the touch's implicit capture. On iOS that pointerup seems to sometimes never arrive: the
  // hold timer then opens the menu with no finger down, and the full-screen layer would swallow
  // every later touch. A fresh tap on the layer can only mean that, so it closes — on click, not
  // pointerdown: gone by then, the layer can let the tap's click land on Send (Chrome does).
  function rescue() {
    const s = g.current;
    dtrace("cbmenu-rescue", s ? { heldMs: Math.round(performance.now() - s.t0), type: s.type, on: s.on, moved: s.moved, switchOn: !!(switchRef.current && switchRef.current.checked) } : { gesture: false });
    onPointerCancel();
  }
  function tapRow(act) {
    close();
    if (act === "attach") fileRef.current && fileRef.current.click(); // a tap: the picker may open
    else if (act) fire(act);
  }
  const rows = [
    { act: canClear ? "clear" : "", cls: canClear ? "danger" : "danger off", icon: "✕", label: "Clear" },
    null,
    { act: "attach", icon: CB_ICONS.clip, label: "Attach" },
    null,
    { act: "all", icon: "⋯", label: "All skills" },
    ...[...pins].reverse().map((p) => ({ act: p, cls: "skill", icon: CB_ICONS.slash, label: p })),
  ];
  const faceEl =
    face === "rec" ? recLabel : face === "busy" || face === "warm" ? html`<span class="spin"></span>` : canDictate ? CB_ICONS.mic : "＋";
  const label = live ? (face === "busy" ? "Transcribing" : face === "warm" ? "Starting the mic" : "Stop dictating") : canDictate ? "Dictate; hold for more" : "Attach, clear and skills";
  return html`
    <div
      ref=${wrapRef}
      class="cbwrap"
      onPointerDown=${onPointerDown}
      onPointerMove=${onPointerMove}
      onPointerUp=${onPointerUp}
      onPointerCancel=${onPointerCancel}
      onContextMenu=${(e) => e.preventDefault()}
    >
      <button
        class=${"cbtn " + face + (cleaning && face === "idle" ? " cleaning" : "") + (menu ? " open" : "")}
        disabled=${inert}
        aria-label=${label}
        onClick=${(e) => e.detail === 0 && !inert && tap() /* keyboard / VoiceOver activation */}
      >
        ${faceEl}
      </button>
      <input ref=${switchRef} class="cbswitch" type="checkbox" switch tabindex="-1" aria-hidden="true" />
      <input
        ref=${fileRef}
        type="file"
        multiple
        style="display:none"
        onChange=${(e) => {
          const files = [...(e.target.files || [])];
          e.target.value = ""; // allow re-picking the same file
          if (files.length) onFiles(files);
        }}
      />
    </div>
    ${menu &&
    html`<div class="cblayer" onClick=${menu === "drag" ? rescue : undefined}>
      <div class=${menu === "tap" ? "cbscrim" : "cbdim"} onPointerDown=${menu === "tap" ? close : undefined}></div>
      <div ref=${menuRef} class=${"cbmenu" + (muted ? " muted" : "")} role="menu">
        ${rows.map((r, i) =>
          r
            ? html`<button
                key=${r.label}
                role="menuitem"
                class=${"cbrow" + (r.cls ? ` ${r.cls}` : "") + (active && r.act === active ? " on" : "")}
                data-act=${r.act}
                onClick=${menu === "tap" ? () => tapRow(r.act) : undefined}
              >
                <span class="ic">${r.icon}</span><span class="nm">${r.label}</span>
              </button>`
            : html`<div class="cbsep" key=${`sep${i}`}></div>`,
        )}
      </div>
    </div>`}
    ${armed &&
    html`<div class="cblayer">
      <div class="cbscrim" onPointerDown=${() => setArmed(null)}></div>
      <button
        class="cbarmed"
        style=${`left:${Math.min(Math.max(armed.x, 90), innerWidth - 90)}px;top:${armed.y}px`}
        onClick=${() => {
          setArmed(null);
          if (fileRef.current) fileRef.current.click();
        }}
      >
        ${CB_ICONS.clip}<span>Attach</span>
      </button>
    </div>`}
  `;
}

// What sits in the Mac's input box, read at each transcript refresh. A send works around
// it (prepareInput): a draft is stashed and comes back after the submit; a draft on top of
// an existing stash refuses the send with stash-occupied, a shell-mode one with shell-draft.
function MacDraftNote({ draft, replaces, onUse }) {
  if (!draft) return null;
  const note = draft.shell
    ? "shell command at the Mac — clear it there before sending"
    : !draft.text
      ? "stashed draft at the Mac — it returns to the box after your next send"
      : replaces
        ? "sending replaces the Mac draft" + (draft.stashed ? " — the stashed one returns after" : "")
        : draft.stashed
          ? "draft at the Mac, plus a stashed one — clear one there before sending"
          : "draft at the Mac — sending sets it aside, then puts it back";
  // A pasted block or image reads as its placeholder in the capture: copying it would send
  // the placeholder, not the content. A draft the send can't cut would come back after it.
  const usable = onUse && draft.text && !draft.shell && draft.cuttable && !/\[(Pasted text|Image) #\d+/.test(draft.text);
  return html`<div class="macdraft">
    <div class="macdraft-body">
      ${draft.text && !replaces && html`<div class="macdraft-text">${draft.shell ? "! " + draft.text : draft.text}</div>`}
      <div class="macdraft-note">${note}</div>
    </div>
    ${usable && html`<button class="macdraft-use" onClick=${onUse}>use</button>`}
  </div>`;
}

// Walk up from a touch target to the nearest ancestor that actually scrolls horizontally
// (content wider than its box + an overflow-x that scrolls). Used to let the back-swipe
// defer to code blocks / wide tables instead of stealing their horizontal pan.
function hScrollerAt(node) {
  for (let el = node; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") return el;
    }
  }
  return null;
}

// Interactive swipe-right-to-go-back (iOS-style). Set the returned `rootRef` on a
// `.screen` root: the screen tracks the finger, then on release either commits `onBack`
// (past threshold, sliding the rest of the way off first so it reads as one motion) or
// springs home. Only a clearly horizontal-right drag engages, so it never steals vertical
// scroll; it defers to an inner horizontal scroller (e.g. a code block) until that's at
// its left edge. The touchmove listener is non-passive so it can preventDefault and own
// the gesture. `deps` re-binds the listeners when the root node is (re)created.
//
// Listeners live on `document`, not the root: the #app shell is a centered max-width
// column, so on a wide viewport (iPad) the side gutters are OUTSIDE it — a touch that
// starts on <body> delivers its entire event stream to <body>, which element handlers
// can never see. Screens layer (detail → files → diff), each mounting above the last,
// so a mount-ordered stack decides which instance owns the gesture: the topmost only.
const swipeScreens = [];
// The gesture only arms when the touch STARTS in an edge zone: a strip just inside
// either edge of the app column, plus the whole gutters outside it when the viewport
// is wider than the column (iPad landscape). A touch starting mid-content never
// engages — so dragging text-selection handles can't move the screen.
const SWIPE_EDGE_PX = 28;
const CONTENT_MAX_PX = 680; // #app column max-width (index.html)
function inSwipeEdgeZone(x) {
  const colLeft = Math.max(0, (innerWidth - CONTENT_MAX_PX) / 2);
  return x < colLeft + SWIPE_EDGE_PX || x > innerWidth - colLeft - SWIPE_EDGE_PX;
}
function useSwipeBack(onBack, deps = []) {
  const rootRef = useRef(null);
  const drag = useRef({ x: 0, y: 0, active: false, dx: 0, decided: true });

  useEffect(() => {
    const token = {};
    swipeScreens.push(token);

    function onStart(e) {
      if (swipeScreens[swipeScreens.length - 1] !== token) return; // not the visible screen
      const p = e.changedTouches[0];
      // The composer button sits at the left edge, and its menu drag runs up and to the right.
      if (!inSwipeEdgeZone(p.clientX) || (e.target.closest && e.target.closest(".cbwrap"))) {
        drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: true };
        return;
      }
      drag.current = { x: p.clientX, y: p.clientY, active: false, dx: 0, decided: false, hScroller: hScrollerAt(e.target) };
      if (rootRef.current) rootRef.current.style.transition = "none";
    }
    function onMove(e) {
      const el = rootRef.current;
      if (!el) return;
      const p = e.changedTouches[0];
      const dx = p.clientX - drag.current.x;
      const dy = p.clientY - drag.current.y;
      if (!drag.current.decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        drag.current.decided = true;
        const horizRight = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.3; // horizontal-right only
        const sc = drag.current.hScroller;
        drag.current.active = horizRight && (!sc || sc.scrollLeft <= 0);
      }
      if (!drag.current.active) return;
      e.preventDefault();
      const tx = Math.max(0, dx);
      drag.current.dx = tx;
      el.style.transform = `translateX(${tx}px)`;
      el.style.opacity = String(1 - Math.min(tx / innerWidth, 1) * 0.35);
    }
    function onEnd() {
      const el = rootRef.current;
      if (!el || !drag.current.active) return;
      drag.current.active = false;
      if (drag.current.dx > Math.min(innerWidth * 0.32, 140)) {
        el.style.transition = "transform 0.2s ease-out, opacity 0.2s ease-out";
        el.style.transform = `translateX(${innerWidth}px)`;
        el.style.opacity = "0";
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          onBack();
        };
        el.addEventListener("transitionend", finish, { once: true });
        setTimeout(finish, 240); // fallback if transitionend is dropped
        return;
      }
      el.style.transition = "transform 0.2s ease-out, opacity 0.2s ease-out"; // spring home
      el.style.transform = "";
      el.style.opacity = "";
    }

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      swipeScreens.splice(swipeScreens.indexOf(token), 1);
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, deps);

  return { rootRef };
}

function Detail() {
  const t = transcript.value;
  // A History row older than discovery's 24h sweep has no sessions.value entry — the
  // stand-in from openHistoryRow carries its header metadata + restore state instead.
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  const status = session ? session.status : "";
  const turns = t ? t.turns : []; // full active branch — upCount/canCode compute over THIS
  // Optimistic rewind: show only the turns before the rewound message until the resend lands
  // (see rewindFloor). upCount/canCode still derive from the FULL branch (Claude's picker is
  // un-rewound until the resend), so a second rewind mid-window still targets correctly.
  const floor = rewindFloor.value;
  const keepTurns = floor ? floor.keepTurns : turns.length;
  const displayTurns = floor ? turns.slice(0, keepTurns) : turns;
  // User turns in the DISPLAYED thread, by text (landedSends). Used to suppress optimistic
  // bubbles whose message has landed since it was sent — a
  // render-time guard so a just-sent message never shows twice (the SSE only watches hook
  // events, so the pendingSends cleanup in refreshTranscript can lag the fetch). Scoped to
  // displayTurns so a rewound-then-resent message still shows as a pending bubble.
  // Messages still sitting in Claude's input queue — sent mid-turn, not yet consumed.
  // Gated on a running/waiting status: on an idle session a surviving entry is a stale
  // leftover (interrupt/popAll edge), not something about to run.
  const queued =
    t && (status === "running" || status === "waiting") ? withBangPrefix(t.queuedPending || [], sentBangs) : [];
  const landed = landedSends(displayTurns);
  // Queue entries count as landed too: the outlined queued bubble renders them, so the
  // optimistic copy of the same text must stand down.
  const queuedTexts = new Set(queued.map((q) => q.trim()));
  const hasLanded = (key, after) => queuedTexts.has(key) || sendLanded(landed, key, after);
  // A compaction in flight renders as one live divider row (CompactingRow), standing in
  // for both the /compact sent from here (until its summary lands) and the bridge's
  // `compacting`. A summary newer than the PreCompact means it already landed.
  const pendingCompact = pendingSends.value.find(
    (p) => isCompactCommand(p.text) && !p.queued && !hasLanded(p.text.trim(), p.after),
  );
  const compactingSince = t && t.compactingSince ? Date.parse(t.compactingSince) : null;
  const lastSummaryAt = Math.max(0, ...displayTurns.filter((x) => x.compactSummary && x.at).map((x) => Date.parse(x.at)));
  const compactingLive =
    !!(t && t.compacting && !(compactingSince && lastSummaryAt >= compactingSince)) || !!pendingCompact;
  const compactingFrom = compactingSince || (pendingCompact && pendingCompact.deliveredAt) || null;
  const rawQuestions = t && (t.openQuestions || (t.openQuestion ? [t.openQuestion] : null));
  // "Chat about this" and a just-tapped answer/decision optimistically hide the blocking
  // card so the dock flips immediately, before the server resolves and the poll catches up.
  const optimisticHide =
    clarifying.value === selectedId.value ||
    deciding.value === selectedId.value ||
    (decidingQuestion.value && decidingQuestion.value.id === selectedId.value);
  const questions = optimisticHide ? null : rawQuestions;
  const approval = optimisticHide ? null : t && t.approval;
  const dd = decidingDialog.value;
  const dialog =
    optimisticHide || !t || !t.dialog || (dd && dd.id === selectedId.value && dd.sig === dialogSig(t.dialog))
      ? null
      : t.dialog;
  // While blocked on a question/approval/dialog, the structured answer UI takes the dock —
  // otherwise it's the free-text composer (this is the "replace the message box with
  // the question/answers" behavior).
  const blocked = questions || approval || dialog;
  // The in-flight tool's own chip renders live once its tool_use record is in the thread;
  // until then a stand-in chip (RunningTool) holds its place at the bottom.
  const liveInThread =
    !!(t && t.pendingTool) &&
    displayTurns.some((turn) =>
      (turn.content || []).some((b) => b.type === "tool_use" && b.id === t.pendingTool.toolUseId),
    );
  // An archived session has no live pane: sends/answers would fail with `no-pane`. When it's
  // not actually blocked (discovery can mislabel a live blocked session as archived — those
  // stay answerable), lock the composer and show a standing notice instead of a dead end.
  const archived = status === "archived" && !blocked;

  // Swipe-right-to-go-back translates the whole Detail screen (rootRef) back to the list.
  const { rootRef } = useSwipeBack(back);
  const scrollRef = useRef(null); // the thread is the ONLY scroll region (app-shell layout)
  const follow = useRef(true); // auto-scroll only while the user is near the bottom
  const [showJump, setShowJump] = useState(false); // floating "jump to latest" button
  const lastId = useRef(null);

  // Attention-jump button: count of OTHER blocked sessions (the queue minus this one).
  const otherAttention = attentionSessions().filter((s) => s.id !== selectedId.value).length;

  // Background work — agents the session fanned out to plus background scripts it is
  // waiting on (run_in_background Bash, no completion notification yet). Both are the
  // same harness machinery (tasks + task-notification) and share one surface: the
  // navbar pill (glance) → the AgentList sheet (labels). A script wait is the case
  // where status honestly reads "ready" while work is in flight — the mint pill is
  // the in-detail tell, same affordance as running agents.
  // Every slot counts live items of one kind (🧩 workflows, 🤖 agents, ⏳ waits, ◉ services:
  // a service hands the turn back, so it isn't a ⏳). With nothing live the pill is a bare
  // entry point to the finished list: an all-time total is noise.
  const bgp = bgParts(t);
  const agents = bgp.agents;
  const runningAgents = agents.filter((a) => a.status === "running").length;
  const workflowsLive = bgp.workflows;
  const waits = bgp.scripts.filter((sc) => !sc.service).length;
  const services = bgp.scripts.length - waits;
  const activeWork = runningAgents + workflowsLive.length + bgp.scripts.length;
  const shownLive = activeWork;
  const workflowsStalled = workflowsLive.filter((wf) => workflowStalled(wf.progress, tick.value)).length;
  const pillLabel =
    shownLive > 0
      ? [
          workflowsLive.length > 0 &&
            `${plural(workflowsLive.length, "workflow")} running${workflowsStalled > 0 ? `, ${workflowsStalled} stalled` : ""}`,
          runningAgents > 0 && `${plural(runningAgents, "agent")} running`,
          waits > 0 && `${plural(waits, "wait")} running`,
          services > 0 && `${plural(services, "service")} up`,
        ]
          .filter(Boolean)
          .join(", ")
      : "nothing running";

  // 15s safety poll while any background work is live — covers agent hard-kills (which
  // fire no SubagentStop hook) and a script wake that produces no immediate hook edge.
  // SSE stays the instant primary path; this stops the moment everything is done.
  useEffect(() => {
    if (activeWork === 0) return;
    const iv = setInterval(() => {
      refreshTranscript();
      if (openSubagent.value) refreshSubagent();
    }, 15000);
    return () => clearInterval(iv);
  }, [activeWork]);

  // Self-heal on status change. The thread's last refresh for a turn rides on the single
  // Stop-event broadcast — if that response is lost (dropped socket moment, failed fetch,
  // out-of-order overwrite) nothing refetches and the thread freezes until remount. The
  // session's list status keeps updating regardless (the id-less broadcasts refresh the
  // list unconditionally), so a status flip is the one signal that always arrives: use it
  // to refetch the open transcript.
  const prevStatus = useRef(status);
  useEffect(() => {
    if (prevStatus.current === status) return;
    prevStatus.current = status;
    refreshTranscriptSoon();
  }, [status]);

  // 2.5s poll while a send is in flight (optimistic bubble up) or a message sits in
  // Claude's queue. Both states advance WITHOUT any hook event — a mid-turn send fires
  // no UserPromptSubmit when enqueued, and its consumption (queue remove + attachment)
  // is a bare transcript append — so the SSE never wakes and the thread would sit on
  // the optimistic/queued bubble until the next unrelated event or a remount. Stops
  // the moment nothing is pending or queued.
  // A pending restore-on-interrupt polls too: the post-interrupt branch rewrite (the turn
  // dropping off) is a bare transcript change with no hook event, so SSE alone may never
  // deliver the refetch that resolves it.
  const sendsInFlight = pendingSends.value.length + pendingImageSends.value.length;
  const queuedCount = (t && t.queuedPending && t.queuedPending.length) || 0;
  const restorePending = !!(interruptRestore.value && interruptRestore.value.sessionId === selectedId.value);
  // With the stream live the JSONL watcher pushes those bare appends too, and a poll
  // would re-download the whole changed thread — so it only runs while pushes are quiet.
  useEffect(() => {
    if (sendsInFlight === 0 && queuedCount === 0 && !restorePending) return;
    const iv = setInterval(() => {
      if (streamLive() && Date.now() - lastTranscriptPushAt < 10_000) return;
      refreshTranscript();
    }, 2500);
    return () => clearInterval(iv);
  }, [sendsInFlight > 0, queuedCount > 0, restorePending]);

  // Track whether we're pinned to the bottom of the thread. The 80px slack keeps auto-follow
  // alive through small jitters; the floating controls (down button + prompt-nav pill) appear
  // the moment we're off the bottom by that same slack — so "not at bottom" ⇒ buttons shown.
  function syncFloat() {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    follow.current = atBottom;
    setShowJump(!atBottom);
  }

  // Tap the floating button: smooth-scroll to the newest message. Don't pre-arm follow or
  // force a state change here — the post-render effect snaps `scrollTop = scrollHeight`
  // instantly whenever follow is true, which races this smooth scroll and causes the
  // flicker. syncFloat re-arms follow and fades the button out on its own as we land.
  function jumpToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  // Prev/next-prompt navigation: scroll to the user message just above (dir -1) or below
  // (dir +1) the current viewport top. Offsets are measured live from the DOM so they stay
  // correct as bubbles grow/shrink. At the ends it clamps — first prompt / thread bottom.
  function jumpPrompt(dir) {
    const el = scrollRef.current;
    if (!el) return;
    const cTop = el.getBoundingClientRect().top;
    const tops = [...el.querySelectorAll(".bubble.user:not(.pending)")].map(
      (b) => el.scrollTop + b.getBoundingClientRect().top - cTop,
    );
    if (!tops.length) return;
    // A jumped prompt lands `pad + GAP` below the container top. The app shell clears
    // the status-bar safe area, so the prompt never butts against the top edge. The
    // prompt currently in focus therefore sits at offset `scrollTop + pad + GAP` — compare
    // next/prev against THAT line, not raw scrollTop, or the focused prompt reads as "below
    // us" and the next-search keeps re-selecting it (the stuck-button bug).
    const GAP = 12;
    const pad = parseFloat(getComputedStyle(el).paddingTop) || 0;
    const ref = el.scrollTop + pad + GAP;
    let target;
    if (dir < 0) {
      const prev = tops.filter((y) => y < ref - 4);
      target = prev.length ? prev[prev.length - 1] : tops[0];
    } else {
      const next = tops.find((y) => y > ref + 4);
      target = next != null ? next : el.scrollHeight;
    }
    el.scrollTo({ top: Math.max(0, target - pad - GAP), behavior: "smooth" });
  }

  // After each render: re-pin to the newest output (forced on session switch) unless the
  // user has scrolled up to read history.
  const prevPaint = useRef({ partial: false, scrollHeight: 0 }); // last render's tail-slice state
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (lastId.current !== selectedId.value) {
      lastId.current = selectedId.value;
      follow.current = true;
    }
    if (follow.current) el.scrollTop = el.scrollHeight;
    else if (prevPaint.current.partial && t && !t.partial) {
      // The full branch just replaced a tail slice, prepending history above the
      // viewport — offset by the height delta so the turn being read doesn't move.
      el.scrollTop += el.scrollHeight - prevPaint.current.scrollHeight;
    }
    prevPaint.current = { partial: !!(t && t.partial), scrollHeight: el.scrollHeight };
    // Recompute button visibility after the DOM settles (new content can push us off the
    // bottom without firing a scroll event), so the controls don't lag behind streaming.
    syncFloat();
  });

  const usage = t && t.usage;
  const mode = t && t.mode; // permission mode (auto/plan), scraped from the pane
  // Statusline (scraped from the pane) is `<tokens>/<size> (N%) • branch • model • thinking`;
  // only the bare context percent shows, by the title — the token counts behind it drive the
  // color. The pane's own numbers win over `usage`: they're what the session actually reports.
  // The branch lives on the changes card. Mode shows only when it isn't auto: sessions run in
  // auto, so any other mode is the anomaly worth seeing.
  const slParts = t && t.statusline ? t.statusline.split(" • ").map((s) => s.trim()) : [];
  const slPercent = slParts[0] && slParts[0].match(/\((\d+)%\)/);
  const percent = slPercent ? Number(slPercent[1]) : usage ? usage.percent : null;
  const tokens = slPercent ? parseTokenCount(slParts[0]) : usage ? usage.tokens : null;
  return html`
    <div
      class="screen detail"
      ref=${rootRef}
    >
      <div class="scroll thread" ref=${scrollRef} onScroll=${syncFloat}>
        ${!t && (PROTO_VARIANT.value === "0"
          ? html`<div class="typing">loading<span class="dots"></span></div>`
          : html`<${ProtoEmptyThread} />`)}
        ${t &&
        t.partial &&
        html`<div class="tail-loading">loading earlier messages…</div>`}
        <!-- The turn list gets its own parent: as a bare array beside the queued/pending
             arrays and the working line, Preact inserted the turns added when the full
             branch replaced the partial tail AFTER those siblings, stranding them mid-thread. -->
        <div class="turnlist">${(() => {
          // Per user turn: upCount = Up-presses to reach it in the /rewind picker (0 = not a
          // checkpoint, so no rewind offered); canCode = whether any file-editing tool ran
          // after it (offer code-restore only when there's code to restore — Bash edits aren't
          // checkpointed, matching Claude). Both derive from the FULL branch (Claude's picker
          // is un-rewound until the resend), so a second rewind mid-window still targets right.
          const n = turns.length;
          const editAfter = new Array(n).fill(false);
          let sawEdit = false;
          for (let i = n - 1; i >= 0; i--) {
            editAfter[i] = sawEdit;
            if ((turns[i].content || []).some((b) => b.type === "tool_use" && EDIT_TOOLS.has(b.name))) {
              sawEdit = true;
            }
          }
          const upByIndex = upCountByIndex(turns);
          // Reverted prompts (bare-leaf interrupt — see the restore-on-interrupt block):
          // entries recorded at interrupt time, index+text+timestamp guarded — inert once
          // the branch moves past that record. Marker-shaped interrupts are NOT hidden: the
          // Mac TUI keeps those in the conversation, so portkey mirrors it.
          const hiddenIdx = new Set();
          for (const h of hiddenInterrupts.value) {
            if (h.sessionId !== selectedId.value) continue;
            const ht = turns[h.index];
            const matches =
              ht &&
              ht.at === h.at &&
              isPromptTurn(ht) &&
              (ht.content || []).some((b) => b.type === "text" && (b.text || "").trim() === h.text);
            if (matches) hiddenIdx.add(h.index);
          }
          // A /compact queued behind a running turn is written as bare text before the
          // compaction starts; while it runs, the live row stands for it.
          const lastTurn = turns[keepTurns - 1];
          if (compactingLive && lastTurn && lastTurn.command && isCompactCommand(lastTurn.command)) hiddenIdx.add(keepTurns - 1);
          // Time-gap labels: one before the first stamped turn and wherever the thread
          // pauses for more than 5 minutes — the chat convention, so a session reopened
          // an hour later says when things happened without stamping every bubble.
          const GAP_MS = 5 * 60_000;
          const lastPrompt = t && t.lastPromptAt ? Date.parse(t.lastPromptAt) : NaN;
          const visible = (i) => i < keepTurns && !hiddenIdx.has(i);
          const out = [];
          let prevAt = null;
          for (let i = 0; i < turns.length; i++) {
            if (i >= keepTurns) break; // truncated by an optimistic rewind
            if (hiddenIdx.has(i)) continue; // restored to the composer by an interrupt
            const turn = turns[i];
            const at = turn.at ? Date.parse(turn.at) : NaN;
            if (!Number.isNaN(at) && (prevAt === null || at - prevAt > GAP_MS)) {
              out.push(html`<div class="timegap" key=${`g${i}`}>${fmtGap(at)}</div>`);
            }
            if (isToolOnlyTurn(turn)) {
              let j = i;
              while (visible(j + 1) && isToolOnlyTurn(turns[j + 1])) j++;
              if (j - i >= 2) {
                const lastAt = turns[j].at ? Date.parse(turns[j].at) : NaN;
                const stale = !Number.isNaN(lastPrompt) && !Number.isNaN(lastAt) && lastAt < lastPrompt;
                out.push(html`<${ToolBurst} key=${`b${i}`} turns=${turns.slice(i, j + 1)} collapsed=${stale} />`);
                if (!Number.isNaN(lastAt)) prevAt = lastAt;
                i = j;
                continue;
              }
            }
            if (!Number.isNaN(at)) prevAt = at;
            // While the copy is a tail slice, offer no rewind: the floor it would set is
            // an absolute index, wrong the moment the full branch replaces the slice.
            const up = t.partial ? 0 : upByIndex.get(i) || 0;
            out.push(html`<${Turn} key=${i} turn=${turn} upCount=${up} canCode=${editAfter[i]} />`);
          }
          return out;
        })()}</div>
        ${compactingLive && !blocked && html`<${CompactingRow} since=${compactingFrom} />`}
        ${[
          // Queue entries and optimistic sends in one list, in the order they were sent from
          // here (`sendOrder`): during a compaction a prompt stays an optimistic bubble while a
          // `!cmd` sent after it reaches the server queue, and two separate lists showed them
          // in the wrong order. Entries sent from elsewhere sort first.
          ...queued.map((text, i) => ({ at: sendOrder.get(bangKey(text)) || 0, el:
          text.trim().startsWith("!")
            ? html`<div
                class="bang-cmd queued"
                key=${`q${i}`}
                ...${lpProps(lpStartCopyOnly(text))}
              >
                <span class="glyph">!</span>${text.trim().slice(1)}
                <div class="queuedtag">queued</div>
              </div>`
            : html`<div
                class="bubble user queued"
                key=${`q${i}`}
                ...${lpProps(lpStartCopyOnly(text))}
              >
                ${isSlashCommand(text) ? commandBody(text) : text}
                <div class="queuedtag">queued</div>
              </div>` })),
          ...pendingSends.value
          .filter((p) => p !== pendingCompact && !hasLanded(bangKey(p.text), p.after))
          .map(({ text, queued, deliveredAt, sentAt, ackMs }, i) => ({ at: sendOrder.get(bangKey(text)) || Infinity, el:
            // A `!cmd` echo renders as the bash command bubble (no output yet) so the
            // optimistic bubble matches the folded turn it retires into.
            // Once delivered it renders as running (the live tool chip's mint frame, full opacity).
            // Queued ones take the queued look, exactly as a `queuedPending` entry renders.
            text.trim().startsWith("!")
              ? html`<div
                  class=${`bang-cmd ${queued ? "queued" : deliveredAt ? "running" : "pending"}`}
                  key=${`p${i}`}
                  ...${lpProps(lpStartCopyOnly(text))}
                >
                  <span class="glyph">!</span>${text.trim().slice(1)}
                  ${queued
                    ? html`<div class="queuedtag">queued</div>`
                    : deliveredAt
                      ? html`<${RunningTag} since=${deliveredAt} />`
                      : html`<${SendingTag} />`}
                </div>`
              : html`<div
                  class=${`bubble user ${queued ? "queued" : deliveredAt || (PROTO_VARIANT.value !== "0" && ackMs != null) ? "" : "pending"}`}
                  key=${`p${i}`}
                  ...${lpProps(lpStartCopyOnly(text))}
                >${isSlashCommand(text) ? commandBody(text) : text}${queued
                  ? html`<div class="queuedtag">queued</div>`
                  : !deliveredAt && !(PROTO_VARIANT.value !== "0" && ackMs != null) && html`<${SendingTag} since=${sentAt} />`}</div>` })),
        ].sort((x, y) => x.at - y.at).map((x) => x.el)}
        ${pendingImageSends.value
          .filter((e) => !hasLanded(stripAttachmentPrefix(e.text).trim(), e.after))
          .map(
            (entry, i) => html`<div
            class="bubble user pending imgbubble"
            key=${`pi${i}`}
            ...${lpProps(entry.text ? lpStartCopyOnly(entry.text) : undefined)}
          >
            ${entry.urls.length > 0 && html`<div class="bubthumbs">${entry.urls.map((u) => html`<img src=${u} alt="" key=${u} onClick=${() => (lightbox.value = u)} />`)}</div>`}
            ${(entry.files || []).map((n) => html`<div class="bubfile" key=${n}>📎 ${n}</div>`)}
            ${entry.text && html`<div>${entry.text}</div>`}
            <${SendingTag} />
          </div>`,
          )}
        ${t && t.pendingTool && !blocked && !liveInThread && html`<${RunningTool} tool=${t.pendingTool} />`}
        ${t && status === "running" && !blocked && !t.pendingTool && !compactingLive && html`<${Working} since=${t.lastPromptAt} />`}
        ${!archived && html`<${ChangesCard} />`}
      </div>
      <div class="dock">
        <div class="dockbtns">
          ${displayTurns.filter(isPromptTurn).length >= 2 &&
          html`<div class=${`promptnav${showJump ? " show" : ""}`}>
            <button onClick=${() => jumpPrompt(-1)} aria-label="Previous prompt">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6 15l6-6 6 6" />
              </svg>
            </button>
            <button onClick=${() => jumpPrompt(1)} aria-label="Next prompt">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
          </div>`}
          <button
            class=${`scrollbtn${showJump ? " show" : ""}`}
            onClick=${jumpToBottom}
            aria-label="Scroll to latest"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
        </div>
        <div class=${"dock-inner" + (blocked ? " card" : "")}>
          ${archived
            ? session && (session.restorable === "yes" || session.restorable === "relocated")
              ? html`<div class="flash archived restore-row">
                  <button
                    class="primary restore-btn"
                    disabled=${restoring.value}
                    onClick=${restoreSession}
                  >
                    ${restoring.value
                      ? "Restoring…"
                      : session.restorable === "relocated"
                        ? `⟲ Restore in ${session.repo}`
                        : "⟲ Restore session"}
                  </button>
                  ${session.restorable === "relocated" &&
                  !flash.value &&
                  html`<span class="restore-note">worktree gone — resumes in the base repo</span>`}
                  ${flash.value && html`<span class="restore-err">${flash.value}</span>`}
                </div>`
              : session && session.restorable === "no"
                ? html`<div class="flash archived">Repo folder is gone — readable, but nowhere to restore.</div>`
                : html`<div class="flash archived">Archived — resume from your Mac to continue this session.</div>`
            : flash.value &&
              html`<div class=${"flash" + (flashKind.value ? ` ${flashKind.value}` : "")}>
                ${flash.value}
                ${flashKind.value === "notice" && flashUndo.value &&
                html`<button
                  class="flashundo"
                  onClick=${() => {
                    const undo = flashUndo.value;
                    flash.value = "";
                    flashUndo.value = null;
                    undo();
                  }}
                >Undo</button>`}
              </div>`}
          <div class="navbar">
            <button class="iconbtn" onClick=${back} aria-label="Back to sessions">‹</button>
            <div class="navtitle">
              ${session && html`<span class="dot" style=${dotStyle(session)}></span>`}
              <span class="navname">${session ? listTitle(session) : "session"}</span>
              ${percent != null &&
              html`<span class="navctx" style=${`color:${usageColor(tokens)}`} title=${`${percent}% of the context window`}
                >${percent}%</span
              >`}
              ${mode && !/auto/i.test(mode) && html`<span class="modebadge">${shortMode(mode)}</span>`}
              ${PROTO_VARIANT.value === "0"
                ? t && !transcriptFresh.value && html`<span class="syncing"><span class="livedot">⦿</span> syncing…</span>`
                : html`<${ProtoTitleStatus} short=${true} />`}
            </div>
            ${(agents.length > 0 || activeWork > 0 || bgp.ended.length > 0) &&
            html`<button
              class="agentspill${shownLive > 0 ? "" : " archive"}"
              onClick=${() => (showAgents.value = true)}
              aria-label=${`Background work: ${pillLabel}`}
              aria-haspopup="dialog"
              aria-expanded=${showAgents.value}
            >
              ${shownLive > 0
                ? html`${workflowsLive.length > 0 &&
                    html`<span class="slot">🧩<span class="run${workflowsStalled > 0 ? " stalled" : ""}">${workflowsLive.length}</span></span>`}${runningAgents > 0 &&
                    html`<span class="slot">🤖<span class="run">${runningAgents}</span></span>`}${waits > 0 &&
                    html`<span class="slot">⏳<span class="run">${waits}</span></span>`}${services > 0 &&
                    html`<span class="slot">◉<span class="run">${services}</span></span>`}`
                : html`<span class="slot">${agents.length > 0 ? "🤖" : "🧩"}</span>`}<span class="more" aria-hidden="true">+</span>
            </button>`}
            ${session &&
            html`<button
              class="iconbtn morebtn"
              onClick=${() => (sessionMenu.value = session)}
              aria-label="Session actions"
            >
              ⋯
            </button>`}
            ${otherAttention > 0 &&
            html`<button class="attn" onClick=${gotoNextAttention} aria-label="Next session needing attention">
              ⚡ ${otherAttention} ›
            </button>`}
          </div>
          ${questions
            ? html`<${QuestionCard} questions=${questions} toolUseId=${t.pendingTool && t.pendingTool.toolUseId} />`
            : approval
              ? html`<${ApprovalCard} approval=${approval} />`
              : dialog
                ? html`<${DialogCard} dialog=${dialog} />`
                : html`<${Composer} disabled=${archived} status=${status} />`}
        </div>
      </div>
    </div>
  `;
}

// Long-press action sheet for a user message: copy, or rewind to before it via Claude's
// /rewind picker (driven + verified server-side). Rewind is hidden while the session is
// busy (the picker only opens at the prompt).
function ActionSheet() {
  const m = menuText.value;
  // Rewind discards the thread's tail (and, for "both", file changes) — like the session
  // sheet's Archive, it takes a second tap that swaps the sheet to an explicit confirm.
  const [confirm, setConfirm] = useState(null); // null | "conversation" | "both"
  useEffect(() => setConfirm(null), [m]);
  if (m == null) return null;
  const close = () => (menuText.value = null);
  const session = sessions.value.find((s) => s.id === selectedId.value);
  const busy = session && (session.status === "running" || session.status === "waiting");
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheetpreview">${m.text}</div>
          ${confirm
            ? html`
                <div class="sheethint">
                  ${confirm === "both"
                    ? "Removes everything after this message and resets code files to that point — changes made since are discarded. The message returns to the composer."
                    : "Removes everything after this message from the conversation. The message returns to the composer; code files stay as they are."}
                </div>
                <button class="danger-fill" onClick=${() => rewind(confirm)}>
                  ${confirm === "both" ? "Rewind code + conversation" : "Rewind conversation"}
                </button>
                <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
            : html`
                <button class="vrow" onClick=${() => copyMessage(m.text)}>
                  <span class="vg">${vicon(VICONS.copy)}</span>Copy
                </button>
                ${!m.assistant &&
                !busy &&
                m.upCount > 0 &&
                html`<button class="vrow danger" onClick=${() => setConfirm("conversation")}>
                  <span class="vg">${vicon(VICONS.undo)}</span>Rewind conversation to here
                </button>`}
                ${!m.assistant &&
                !busy &&
                m.upCount > 0 &&
                m.canCode &&
                html`<button class="vrow danger" onClick=${() => setConfirm("both")}>
                  <span class="vg">${vicon(VICONS.code)}</span>Rewind code + conversation
                </button>`}
                ${!m.assistant &&
                !m.copyOnly &&
                busy &&
                html`<div class="sheethint">Rewind is available at the prompt.</div>`}
                <button class="sheetcancel" onClick=${close}>Cancel</button>`}
        </div>
      </div>
    </div>
  `;
}

// Long-press action sheet for a session ROW (home list). A header identifies the session
// being acted on (status dot + name + repo · subline + age), then the actions. Archive is
// destructive (kills the live Claude process), so it takes a second tap that swaps the
// sheet to an explicit confirm — no accidental kills from a fat-fingered long-press.
// Stroke icons for the sheets' glyph columns (session, message) — same feather family
// as the bell/history buttons, tinted via currentColor (the reason these aren't emoji).
const vicon = (paths) =>
  html`<svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    dangerouslySetInnerHTML=${{ __html: paths }}
  ></svg>`;
const VICONS = {
  open: '<path d="M9 18l6-6-6-6"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  block: '<path d="M18 6L6 18M6 6l12 12"/>',
  undo: '<path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  fork: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  done: '<path d="M20 6L9 17l-5-5"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  sliders:
    '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
};

// Phone snooze presets — one-tap chips in the session sheet; the server validates the
// same list and computes the wake (hours exact, day presets at 8AM local).
const SNOOZE_PRESETS = [
  ["1h", "1h"],
  ["4h", "4h"],
  ["tomorrow", "tmrw"],
  ["3d", "3d"],
  ["7d", "7d"],
];

function SessionSheet() {
  const s = sessionMenu.value;
  const [confirm, setConfirm] = useState(null); // null | "archive" | "fork" | "snooze" | "block" — the open sub-state
  const [note, setNote] = useState(""); // block-note draft (block sub-state only)
  const [pendingPreset, setPendingPreset] = useState(null); // snooze sub-state: the preset awaiting confirm
  // The sheet returns null when closed instead of unmounting, so `confirm` would
  // otherwise persist — reset it each time the target changes (open/close/switch).
  useEffect(() => {
    setConfirm(null);
    setNote("");
    setPendingPreset(null);
  }, [s]);
  if (s == null) return null;
  const close = () => (sessionMenu.value = null);
  const sub = subLine(s);
  // Inbox verbs show on rows the inbox knows (`inbox` tag from the payload), in both
  // views. Done rows trade the disposal verbs for Un-archive; parked rows add Unpark.
  const section = s.inbox && s.inbox.section;
  const canPark = !!s.inbox && section !== "done";
  const parked = section === "parked";
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheethead">
            <span class="dot" style=${dotStyle(s)}></span>
            <span class="grow">
              <span class="name">${listTitle(s)}</span>
              <span class="sub">${sub ? `${s.repo} · ${sub}` : s.repo}</span>
            </span>
            <span class="age">${formatAge(activityAt(s))}</span>
          </div>
          ${confirm === "archive"
            ? html`
                <div class="sheethint">
                  ${s.paneId
                    ? "This ends the live Claude session. Your conversation is saved — resume it from your Mac anytime."
                    : "Marks the session done. Your conversation is saved — resume it anytime."}
                </div>
                <button class="danger-fill" onClick=${archiveSession}>Archive session</button>
                <button class="sheetcancel" onClick=${() => setConfirm(null)}>Keep running</button>`
            : confirm === "fork"
              ? html`
                  <div class="sheethint">
                    Forks this conversation into a new session on your Mac. The original keeps running untouched.
                  </div>
                  <button class="accent-fill" onClick=${forkSession}>Fork session</button>
                  <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
              : confirm === "snooze"
                ? html`
                    <div class="sheethint">
                      Claude is mid-turn — snoozing ends the run and parks the session until it
                      wakes.
                    </div>
                    <button class="accent-fill" onClick=${() => snoozeSession(pendingPreset)}>
                      Snooze
                      ${(SNOOZE_PRESETS.find(([p]) => p === pendingPreset) || [])[1] || pendingPreset}
                    </button>
                    <button class="sheetcancel" onClick=${() => (setConfirm(null), setPendingPreset(null))}>
                      Cancel
                    </button>`
                : confirm === "block"
                ? html`
                    <div class="sheethint">
                      Parks the session until you unblock it. The pane ends; the note says what it waits on.
                    </div>
                    <input
                      class="blockinput"
                      placeholder="blocked on…"
                      value=${note}
                      onInput=${(e) => setNote(e.target.value)}
                      onKeyDown=${(e) => e.key === "Enter" && blockSession(note)}
                    />
                    <button class="accent-fill" onClick=${() => blockSession(note)}>Block</button>
                    <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
                : html`
                    ${selectedId.value !== s.id &&
                    html`<button class="vrow" onClick=${() => (close(), open(s.id))}>
                      <span class="vg">${vicon(VICONS.open)}</span>Open
                    </button>`}
                    ${canPark &&
                    html`<div class="snoozerow">
                      <span class="vg" title="snooze until…">${vicon(VICONS.moon)}</span>
                      ${SNOOZE_PRESETS.map(
                        // A running session gets a confirm interposed — one tap would
                        // kill an in-flight turn (parity with the sidebar, which hides
                        // snooze on Running rows entirely).
                        ([preset, label]) =>
                          html`<button
                            key=${preset}
                            onClick=${() =>
                              s.status === "running"
                                ? (setPendingPreset(preset), setConfirm("snooze"))
                                : snoozeSession(preset)}
                          >
                            ${label}
                          </button>`,
                      )}
                    </div>`}
                    ${canPark &&
                    html`<button class="vrow" onClick=${() => setConfirm("block")}>
                      <span class="vg">${vicon(VICONS.block)}</span>Block…
                    </button>`}
                    ${parked &&
                    html`<button class="vrow" onClick=${unparkSession}>
                      <span class="vg">${vicon(VICONS.undo)}</span>${s.inbox.note != null ? "Unblock" : "Unsnooze"}
                    </button>`}
                    ${section === "done" &&
                    html`<button class="vrow" onClick=${unarchiveSession}>
                      <span class="vg">${vicon(VICONS.undo)}</span>Un-archive
                    </button>`}
                    ${selectedId.value === s.id &&
                    s.paneId &&
                    html`<button class="vrow" onClick=${() => (close(), (configSheet.value = true))}>
                      <span class="vg">${vicon(VICONS.sliders)}</span>
                      <span class="grow">Model · effort</span>
                      <span class="cfgval">${configLabel(transcript.value)}</span>
                    </button>`}
                    <button class="vrow" onClick=${() => setConfirm("fork")}>
                      <span class="vg">${vicon(VICONS.fork)}</span>Fork session…
                    </button>
                    <button class="vrow" onClick=${() => (close(), copyText(s.id))}>
                      <span class="vg">${vicon(VICONS.copy)}</span>Copy session ID
                    </button>
                    ${section !== "done" &&
                    html`<button class="vrow danger" onClick=${() => setConfirm("archive")}>
                      <span class="vg">${vicon(VICONS.done)}</span>Archive session…
                    </button>`}
                    <button class="sheetcancel" onClick=${close}>Cancel</button>`}
        </div>
      </div>
    </div>
  `;
}

// Background-work sheet — everything the session runs beside the main conversation, in one
// list. In-flight work first: workflows (one row each with its progress; their own
// agents never get rows), background scripts (they explain a session that reads "ready"
// while mid-work, and have no other surface — no conversation behind a shell loop), then
// running agents. Then work that finished SINCE YOUR LAST PROMPT (fresh reports — likely
// why the sheet was opened), then everything older collapsed behind one "earlier" row:
// fan-out-heavy sessions pile up dozens of stale rows, but finished reports must stay
// reachable — the drill-in is the only place a phone user can read them (tool_results are
// stripped from the thread). Running rows show elapsed time on the right, finished ones
// time since.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// A workflow with no agent finishing this long reads as stalled. Across 51 real runs the
// longest healthy gap was 9.5m (the wait for the first agent); runs whose agents all
// failed finished none, and retries alone never count as progress. Mirrors the server's
// WORKFLOW_STALL_MS (core/background-tasks.ts), which picks Home's lead by it.
const WORKFLOW_QUIET_MS = 15 * 60_000;

// Modal keyboard rules for a sheet or push: Escape closes, and Tab wraps between the
// container's first and last buttons (Shift+Tab from the focused title too), so focus
// can't walk into the session behind it.
function useDialogKeys(active, titleRef, container, onClose) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e) => {
      if (e.key === "Escape") return onClose();
      if (e.key !== "Tab") return;
      const buttons = [...document.querySelectorAll(`${container} button`)];
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (!first || !last) return;
      const atStart = document.activeElement === first || document.activeElement === titleRef.current;
      if (e.shiftKey && atStart) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
}

// "91/165" when the total was read off Claude Code's screen this time, else "91 done".
const workflowCount = (p) => (p.total ? `${p.done}/${p.total}` : `${p.done} done`);

function workflowStalled(p, now) {
  return !!p && now - p.lastAt > WORKFLOW_QUIET_MS;
}

// Background work runs inside its session's Claude process: with none (an archived or
// History session) a "running" agent was killed with it and a pending workflow will never
// report, whatever their own files say. Scripts and monitors are dropped; the rest are
// shown stopped.
function bgParts(t) {
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  const live = !session || session.status === "running" || session.status === "ready" || session.status === "waiting";
  const agents = (t && t.subagents) || [];
  const pending = (t && t.pendingScripts) || [];
  const ended = (t && t.endedWorkflows) || [];
  if (live) {
    return {
      agents,
      workflows: pending.filter((sc) => sc.kind === "workflow"),
      scripts: pending.filter((sc) => sc.kind !== "workflow"),
      ended,
    };
  }
  return {
    agents: agents.map((a) => (a.status === "running" ? { ...a, status: "stopped" } : a)),
    workflows: [],
    scripts: [],
    ended: [...pending.filter((sc) => sc.kind === "workflow").map((wf) => ({ ...wf, status: "killed" })), ...ended],
  };
}

function AgentList() {
  const [showOlder, setShowOlder] = useState(false);
  const titleRef = useRef(null);
  const open = showAgents.value;
  const close = () => {
    showAgents.value = false;
    setShowOlder(false);
    // Hand focus back to the pill that opened the sheet, not to <body>.
    const pill = document.querySelector(".agentspill");
    if (pill) pill.focus();
  };
  useEffect(() => {
    if (open && titleRef.current) titleRef.current.focus();
  }, [open]);
  useDialogKeys(open, titleRef, ".sheet[role=dialog]", close);
  if (!open) return null;
  const now = tick.value;
  const t = transcript.value;
  const { agents: list, workflows, scripts, ended } = bgParts(t);
  // Boundary unknown (no prompt yet / no finish time) → err toward fresh: hiding a report
  // is worse than one extra row.
  const lastPrompt = t && t.lastPromptAt ? new Date(t.lastPromptAt).getTime() : null;
  const isFreshAt = (at) => !lastPrompt || !at || new Date(at).getTime() >= lastPrompt;
  const running = list.filter((a) => a.status === "running");
  // Finished agents and ended workflows interleave, newest first.
  const finished = [
    ...list.filter((a) => a.status !== "running").map((a) => ({ at: a.finishedAt || a.startedAt, agent: a })),
    ...ended.map((wf) => ({ at: wf.endedAt || wf.launchedAt, workflow: wf })),
  ].sort((x, y) => (y.at || "").localeCompare(x.at || ""));
  const fresh = finished.filter((f) => isFreshAt(f.at));
  const notFresh = finished.filter((f) => !isFreshAt(f.at));
  // With nothing running or new, the newest few stay open instead of one collapsed row.
  const quiet = fresh.length === 0 && running.length + workflows.length + scripts.length === 0;
  const recent = quiet ? notFresh.slice(0, 3) : [];
  const older = notFresh.slice(recent.length);
  // Drill-in prev/next walks the DISPLAY order, older included, so nothing is unreachable.
  const ordered = [...running, ...finished.filter((f) => f.agent).map((f) => f.agent)];
  const ago = (at) => (at ? formatTimeAgo(at, { now }) : "");
  const elapsed = (at) => formatTimeAgo(at, { now, verbose: true }) || "now";
  const dot = (color) => html`<span class="dot" aria-hidden="true" style=${`background:${color}`}></span>`;
  const warn = (text) => html`<span class="warn">${text}</span>`;
  const bad = (text) => html`<span class="bad">${text}</span>`;
  const join = (parts) => parts.filter(Boolean).map((part, i) => html`${i > 0 ? " · " : ""}${part}`);
  // Every row has Home's shape: dot, name, one short sub-line, a time on the right (elapsed
  // under Running, time since under Finished — the section says which), › when tappable.
  // Dots: mint running, white new since your last prompt, dim older; peach only warns.
  // Inert rows (no drill-in target) are divs with an invisible chevron so times line up,
  // and carry their sentence as visually-hidden text with the visible parts aria-hidden:
  // one screen-reader stop. Real text, not an aria-label on a group — iOS VoiceOver can
  // skip a group whose children are all hidden.
  const inert = (key, spoken, color, name, sub, time) => html`
    <div class="agent-row script" key=${key}>
      <span class="vh">${spoken.filter(Boolean).join(", ")}</span>
      <span class="inert-body" aria-hidden="true">
        ${dot(color)}
        <span class="grow"><span class="name">${name}</span><span class="sub">${sub}</span></span>
        <span class="when">${time}</span>
        <span class="chev ghost">›</span>
      </span>
    </div>
  `;
  const agentRow = (a, isFresh) => {
    const live = a.status === "running";
    const stopped = a.status === "stopped";
    const time = live ? a.startedAt && elapsed(a.startedAt) : ago(a.finishedAt);
    return html`
      <button
        type="button"
        class="agent-row"
        key=${a.agentId}
        onClick=${() => openAgent(a, ordered)}
        style=${a.spawnDepth > 1 ? `padding-left:${12 + Math.min(a.spawnDepth - 1, 4) * 14}px` : ""}
      >
        ${dot(live ? "var(--mint)" : isFresh ? "var(--fg)" : "var(--dim)")}
        <span class="grow">
          <span class="name">${a.description || a.agentType}</span>
          <span class="sub">${a.agentType}${stopped ? " · stopped" : html`<span class="vh">, ${live ? "running" : "done"}</span>`}</span>
        </span>
        ${time && html`<span class="when">${time}<span class="vh">${live ? " elapsed" : " ago"}</span></span>`}
        <span class="chev" aria-hidden="true">›</span>
      </button>
    `;
  };
  // A monitor's latest event is its progress; a plain script has only its label.
  const scriptRow = (sc) => {
    const monitor = sc.deadline != null;
    const kind = sc.service ? "service" : monitor ? "monitor" : "script";
    return inert(
      sc.toolUseId,
      [sc.label, sc.service ? "service, up" : `${kind}, running`, monitor && sc.lastEvent && `last event: ${sc.lastEvent}`, `${elapsed(sc.launchedAt)} elapsed`],
      "var(--mint)",
      sc.label,
      monitor && sc.lastEvent ? `${kind} · ${sc.lastEvent}` : kind,
      elapsed(sc.launchedAt),
    );
  };
  // A live workflow's sub-line: a stall first, then agents done, then the phase, so
  // truncation only ever cuts the phase. No planned total is recorded while a run lives.
  const workflowRow = (wf) => {
    const p = wf.progress;
    const stalled = workflowStalled(p, now);
    const sub = !p
      ? "🧩 workflow"
      : html`🧩 ${join([stalled && warn(`stalled ${ago(p.lastAt)}`), p.total || p.done > 0 || stalled ? workflowCount(p) : "starting", p.phase])}`;
    return inert(
      wf.toolUseId,
      [
        wf.label,
        stalled ? `workflow stalled, no agent finished in ${ago(p.lastAt)}` : "workflow running",
        p && (p.total ? `${p.done} of ${p.total} agents done` : `${p.done} agents done`),
        p && p.phase && `${p.phase} phase`,
        `${elapsed(wf.launchedAt)} elapsed`,
      ],
      stalled ? "var(--peach)" : "var(--mint)",
      wf.label,
      sub,
      elapsed(wf.launchedAt),
    );
  };
  const endedRow = (wf, isFresh) => {
    const o = wf.outcome;
    const stopped = wf.status === "killed";
    // Every agent failing is a failed run, whatever the notice's status word says.
    const failed = !!o && o.done === 0 && o.failed > 0;
    // Only the outcome: how it ended and whether agents failed. Counts and run time don't
    // change what you do next.
    const outcome = stopped ? "stopped" : failed ? "failed" : "completed";
    return inert(
      wf.toolUseId,
      [wf.label, `workflow ${outcome}${wf.endedAt ? ` ${ago(wf.endedAt)} ago` : ""}`, !failed && o && o.failed > 0 && `${o.failed} agents failed`],
      failed ? "var(--red)" : isFresh ? "var(--fg)" : "var(--dim)",
      wf.label,
      html`🧩 ${join([failed ? bad(outcome) : outcome, !failed && o && o.failed > 0 && bad(`${o.failed} failed`)])}`,
      ago(wf.endedAt),
    );
  };
  const finishedRow = (f, isFresh) => (f.agent ? agentRow(f.agent, isFresh) : endedRow(f.workflow, isFresh));
  const stalledCount = workflows.filter((wf) => workflowStalled(wf.progress, now)).length;
  const liveCount = workflows.length + scripts.length + running.length;
  const finishedCount = finished.length;
  const olderCount = older.length;
  return html`
    <div class="scrim" onClick=${close}>
      <div
        class="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bgwork-title"
        onClick=${(e) => e.stopPropagation()}
      >
        <div class="sheetgroup">
          <h2 class="vh" id="bgwork-title" tabindex="-1" ref=${titleRef}>Background work</h2>
          <div class="agents-sheet">
            ${liveCount > 0 &&
            html`<div class="bgsec run">
              running · ${liveCount}${stalledCount > 0 && html`<span class="warn"> · ${stalledCount} stalled</span>`}
            </div>`}
            ${[...workflows].sort((x, y) => workflowStalled(y.progress, now) - workflowStalled(x.progress, now)).map(workflowRow)}
            ${scripts.map(scriptRow)} ${running.map((a) => agentRow(a, true))}
            ${finishedCount > 0 && html`<div class="bgsec">finished · ${finishedCount}</div>`}
            ${fresh.map((f) => finishedRow(f, true))} ${recent.map((f) => finishedRow(f, false))}
            ${olderCount > 0 &&
            html`<button
              type="button"
              class="agent-row older-toggle"
              aria-expanded=${showOlder}
              onClick=${() => setShowOlder(!showOlder)}
            >
              <span class="dot" aria-hidden="true"></span>
              <span class="grow"><span aria-hidden="true">${showOlder ? "▾" : "▸"} </span>${olderCount} earlier</span>
            </button>`}
            ${showOlder && older.map((f) => finishedRow(f, false))}
          </div>
          <button class="sheetcancel" onClick=${close}>Close</button>
        </div>
      </div>
    </div>
  `;
}

// Subagent drill-in — a full-screen push over the detail rendering the agent's conversation
// through the existing Turn. The opening user turn (the task brief) is collapsed under a
// ▸ Brief toggle; the footer steps across sibling agents; the back chevron returns to the
// session. Refreshed by the same SSE wake + 15s poll as the list.
function SubagentView() {
  const o = openSubagent.value;
  const [showBrief, setShowBrief] = useState(false);
  // Swipe-right-to-go-back closes the drill-in. Re-binds when a drill-in opens (dep on
  // agentId): the root node only exists while `o` is set.
  const { rootRef } = useSwipeBack(closeSubagent, [o ? o.agentId : null]);
  const data = subTranscript.value;
  // Land on the last turn once per open: a finished agent's report sits there, below every
  // tool call it took to get it. Later refreshes leave the scroll alone.
  const scrollRef = useRef(null);
  const landed = useRef(null);
  useEffect(() => {
    if (!data) return void (landed.current = null);
    if (!o || landed.current === o.agentId) return;
    landed.current = o.agentId;
    const last = scrollRef.current && scrollRef.current.lastElementChild;
    if (last) last.scrollIntoView({ block: "start" });
  }, [data, o ? o.agentId : null]);
  // Focus follows the push: the drill-in's title, once per agent opened.
  const titleRef = useRef(null);
  useEffect(() => {
    if (o && titleRef.current) titleRef.current.focus();
  }, [o ? o.agentId : null]);
  useDialogKeys(!!o, titleRef, ".subagent-view", closeSubagent);

  if (!o) return null;
  const turns = (data && data.turns) || [];
  // Opening user turn = the task brief; the rest is the agent's actual work.
  const opening = turns[0] && turns[0].role === "user" ? turns[0] : null;
  const body = opening ? turns.slice(1) : turns;
  const sibs = o.siblings || [];
  const idx = sibs.findIndex((s) => s.agentId === o.agentId);
  const prev = idx > 0 ? sibs[idx - 1] : null;
  const next = idx >= 0 && idx < sibs.length - 1 ? sibs[idx + 1] : null;
  return html`
    <div class="screen subagent-view" ref=${rootRef} role="dialog" aria-modal="true" aria-labelledby="subagent-title">
      <div class="subagent-head">
        <button class="iconbtn" onClick=${closeSubagent} aria-label="Back to session">‹</button>
        <span class="grow">
          <h2 class="name" id="subagent-title" tabindex="-1" ref=${titleRef}>${o.description || o.agentType}</h2>
          <span class="sub">${o.agentType}</span>
        </span>
      </div>
      <div class="scroll" ref=${scrollRef}>
        ${!data && html`<div class="sub" style="padding:8px">loading…</div>`}
        ${opening &&
        html`<div class="brief">
          <button class="brief-toggle" onClick=${() => setShowBrief(!showBrief)}>
            ${showBrief ? "▾" : "▸"} Brief
          </button>
          ${showBrief && html`<${Turn} turn=${opening} upCount=${0} canCode=${false} />`}
        </div>`}
        ${body.map((turn, i) => html`<${Turn} key=${i} turn=${turn} upCount=${0} canCode=${false} />`)}
        ${data &&
        turns.length === 0 &&
        html`<div class="sub" style="padding:8px">${data.unavailable ? "transcript unavailable" : "no conversation"}</div>`}
      </div>
      ${(prev || next) &&
      html`<div class="subagent-foot">
        ${prev
          ? html`<button class="sibnav" onClick=${() => openAgent(prev, sibs)}><span aria-hidden="true">‹ </span>${prev.description || prev.agentType}</button>`
          : html`<span class="sibnav-spacer"></span>`}
        ${next
          ? html`<button class="sibnav" onClick=${() => openAgent(next, sibs)}>${next.description || next.agentType}<span aria-hidden="true"> ›</span></button>`
          : html`<span class="sibnav-spacer"></span>`}
      </div>`}
    </div>
  `;
}

// Git status letter → color class (A added, M modified, D deleted; else muted).
const STATUS_CLASS = { A: "st-a", M: "st-m", D: "st-d", R: "st-r" };

// "branch vs base" — the baseline every changed-files surface is measured against. The list
// is everything this BRANCH changed vs its base (committed and uncommitted, your own earlier
// edits and any parallel session's included), not an attribution of what this session did.
// Saying so is what stops "+248 −301" reading as "the agent wrote all that".
const baseline = (d) =>
  d && d.branch ? `${d.branch}${d.base && d.base !== d.branch ? ` vs ${d.base}` : ""}` : "";
// The thread strip's branch line: the leaf only, and the base only when it isn't main. The
// namespace (`marcelmiro/`, `feature/`) and "vs main" are the same on nearly every branch, so
// they distinguish nothing while eating the width the ticket slug needs (the file list's
// header keeps the full baseline); past that, CSS ellipsis.
const stripBaseline = (d) =>
  d && d.branch ? baseline({ ...d, branch: d.branch.slice(d.branch.lastIndexOf("/") + 1), base: d.base === "main" ? "" : d.base }) : "";

// Group chrome for the sync chain (see syncTiers). The un-landed tiers are peach — peach means
// one thing here, "hasn't left this Mac" — and the landed one is muted: it's context, not news.
const TIER_META = {
  uncommitted: { label: "Uncommitted", tone: "t-live" },
  unpushed: { label: "Committed, not pushed", tone: "t-live" },
  pushed: { label: "On GitHub", tone: "t-landed" },
};

// A tier's header: what the group is, how many files, and how much code moved in THAT range —
// the "how much has changed but isn't pushed" number, per group rather than one branch total.
function tierHead(tier) {
  const m = TIER_META[tier.key];
  const n = tier.files.length;
  return html`<div class=${"tier-head " + m.tone}>
    <!-- The landed tier keeps the dot's SPACE but not its ink, so all three group labels
         start on the same column — otherwise "ON GITHUB" hangs left of the others. -->
    <span class=${"sync-dot" + (tier.key === "pushed" ? " dot-off" : "")}></span>
    <span class="tier-name">${m.label}</span>
    <span class="tier-n">${n} file${n === 1 ? "" : "s"}</span>
    <span class="tier-loc"><span class="cadd">+${tier.add}</span> <span class="cdel">−${tier.del}</span></span>
  </div>`;
}

// The card's one-line answer to "has any of this left the Mac?", from the same /changes
// payload the totals come from. Null when everything is on GitHub — then the PR's own LOC
// keeps the slot, as it always has.
const syncChip = (d) =>
  !d || !d.tiers ? null : !d.pushed ? "never pushed" : d.unpushedCount ? `${d.unpushedCount} not pushed` : null;

// One file's status badge + path (dir dimmed, filename bright) + LOC delta — shared by the
// changed-files card preview and the full list so both read identically.
function fileLine(f) {
  const slash = f.path.lastIndexOf("/");
  const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
  return html`
    <span class=${"fl-badge " + (STATUS_CLASS[f.status] || "st-o")}>${f.status || "M"}</span>
    <span class="fl-path"><span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span>
    <span class="fl-stat">
      ${f.binary
        ? html`<span class="cbin">bin</span>`
        : html`<span class="cadd">+${f.add}</span> <span class="cdel">−${f.del}</span>`}
    </span>`;
}

// A 5-cell diffstat bar (GitHub-style): cells filled green for the additions proportion, red
// for deletions, dim for the remainder. Guarantees ≥1 colored cell when a side is non-zero.
function diffBar(add, del) {
  const total = add + del;
  let g = total ? Math.round((add / total) * 5) : 0;
  let r = total ? 5 - g : 0;
  if (add > 0 && g === 0) (g = 1), (r = 4);
  if (del > 0 && r === 0) (r = 1), (g = Math.min(g, 4));
  const cells = [];
  for (let i = 0; i < 5; i++) cells.push(html`<span class=${"db " + (i < g ? "db-a" : i < g + r ? "db-d" : "db-o")}></span>`);
  return html`<span class="diffbar">${cells}</span>`;
}

// The changed-files strip at the END of the scrollable thread (not the fixed dock, so it costs
// no composer viewport). Totals and the PR state only — no file preview: the list is ordered
// latest-modified, so the first three of a 144-file branch are an arbitrary sample that reads
// as a summary (three test files imply "tests only"). Tapping ANYWHERE opens the full list.
// Hidden entirely when the session changed nothing. Refetches on each new transcript revision,
// and again whenever the bridge comes back after a drop.
function ChangesCard() {
  const sid = selectedId.value;
  const rev = transcript.value && transcript.value.rev;
  const online = connected.value;
  // Paint the last-known list for this session immediately (stale-while-revalidate);
  // the fetch below replaces it.
  const [data, setData] = useState(() => (sid && changesDataCache.get(sid)) || null);
  // A session switch must not leave the previous session's files on screen — reset to
  // the NEW session's cached list (or nothing). Declared before the fetch effect so it
  // runs first when `sid` changes.
  useEffect(() => setData((sid && changesDataCache.get(sid)) || null), [sid]);
  useEffect(() => {
    if (!sid) return;
    let stale = false;
    (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        if (!r.ok) return;
        const d = await r.json();
        boundedSet(changesDataCache, sid, d);
        if (!stale) setData(d);
      } catch {
        // Unreachable bridge (the normal state on a train). Keep the last known list rather
        // than replacing it with an empty one — an empty list HIDES the card, which reads as
        // "the agent changed nothing". The global offline banner already says why it's stale.
      }
    })();
    return () => (stale = true);
  }, [sid, rev, online]);
  const pr = usePullRequest(sid);
  const files = (data && data.files) || [];
  const branchLine = stripBaseline(data);
  // No changes: the card stays as the branch's home (the dock shows no branch).
  if (files.length === 0)
    return branchLine ? html`<div class="changes-card empty"><span class="cc-base">${branchLine}</span><span class="cc-count">No changes</span></div>` : null;
  const totAdd = files.reduce((s, f) => s + f.add, 0);
  const totDel = files.reduce((s, f) => s + f.del, 0);
  // The PR chip is display-only here — the strip has ONE action (open the list), and the link
  // out to GitHub lives on the list itself. A merged PR showing at glance level is the point:
  // it says this session's work already landed.
  const prState = pr && PR_TONE[pr.state] ? pr : null;
  // Un-landed work takes the PR's LOC slot: the reason the PR's numbers disagree with the
  // totals right above them beats restating the PR's own delta. A delta equal to those totals
  // says nothing new, so it's left out.
  const chip = syncChip(data);
  // A <div role=button>, NOT a <button>: WebKit (iOS Safari) refuses to render block/flex
  // children inside a <button>, collapsing it to an empty padded box. A div renders its block
  // children everywhere and still takes the click.
  return html`
    <div class="changes-card" role="button" tabindex="0" onClick=${() => (filesView.value = true)}>
      ${branchLine && html`<div class="cc-branch">${branchLine}</div>`}
      <div class="cc-main">
        <span class="cc-count">${files.length} file${files.length === 1 ? "" : "s"}</span>
        <span class="cadd">+${totAdd}</span>
        <span class="cdel">−${totDel}</span>
        ${diffBar(totAdd, totDel)}
        <span class="cc-chev">→</span>
      </div>
      ${(prState || chip) &&
      html`<div class="cc-meta">
        ${prState &&
        html`<span class=${"pr-chip " + PR_TONE[prState.state]}>${prState.state} #${prState.number}</span>${chip ||
        (prState.add === totAdd && prState.del === totDel)
          ? ""
          : prLoc(prState)}`}
        ${chip && html`<span class="sync-chip"><span class="sync-dot"></span>${chip}</span>`}
      </div>`}
    </div>
  `;
}

// Full-screen diff for one file — the branch-vs-base patch (committed + uncommitted), parsed
// by the shared /diff-lines.js and colored here. The header states the baseline it was
// measured against. A big diff collapses to the first 380 lines behind a "Load full diff" tap.
const DIFF_COLLAPSE = 380;
// Strips `@@ -1,4 +1,6 @@` off a hunk header, keeping only git's trailing context (the
// enclosing function). Line numbers are noise on a phone; the function name is the one bit of
// "where am I" worth the row.
const HUNK_RANGE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@ ?/;
// A wholly-new or wholly-deleted file has no context lines and only one kind of change, so the
// gutter marks, row tints and hunk header are constants — three channels spent restating the
// `A`/`D` badge already in the header, at the cost of contrast and 14px of width. Such a file
// renders as a plain listing instead.
const isUniform = (lines) => {
  const kinds = new Set(lines.map((l) => l.t));
  return !kinds.has("ctx") && !(kinds.has("add") && kinds.has("del"));
};
function DiffView() {
  const v = diffView.value;
  const [data, setData] = useState(null);
  const [wrap, setWrap] = useState(false);
  const [full, setFull] = useState(false);
  const { rootRef } = useSwipeBack(() => (diffView.value = null), [v ? v.path : null]);
  const sid = selectedId.value;
  const path = v ? v.path : null;
  const orig = v ? v.orig : null; // old path of a rename → the route diffs both endpoints
  // A row opened from a tier carries that tier's range, so the patch shown is the one its LOC
  // was measured over. A row without a range gets the branch-vs-base diff.
  const from = v && v.from ? v.from : null;
  const to = v && v.to ? v.to : "";
  useEffect(() => {
    if (!path) return;
    setData(null);
    setFull(false);
    let stale = false;
    (async () => {
      try {
        const range = from ? `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : "";
        const q = `path=${encodeURIComponent(path)}${orig ? `&orig=${encodeURIComponent(orig)}` : ""}${range}`;
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/diff?${q}`, { signal: slowTimeout() });
        // A failed REQUEST is not a git answer: keep the two apart so an unreachable bridge
        // never renders as "this file has no changes".
        const d = r.ok ? await r.json() : { error: true };
        if (!stale) setData(d);
      } catch {
        if (!stale) setData({ offline: true });
      }
    })();
    return () => (stale = true);
  }, [path, orig, sid, from, to]);
  if (!v) return null;
  const bad = data && (data.error || data.offline);
  // Re-indent to 2 spaces per level: a 4-space file at depth 5 spends 20 of ~45 phone columns
  // before the first character. Leading whitespace only, levels preserved — see narrowIndent.
  const parsed = data && !bad && data.patch ? narrowIndent(parseDiffLines(data.patch)) : [];
  // A non-empty patch that strips to zero display lines is a metadata-only change (file
  // mode, pure rename) — render a notice, not a blank body.
  const metaOnly = data && !bad && data.patch && parsed.length === 0;
  const ok = parsed.length > 0;
  const lines = parsed;
  const plain = ok && isUniform(lines);
  // A plain listing has no hunk headers to show — a new file's single `@@` row would be a
  // lone piece of diff chrome above otherwise ordinary code.
  const body = plain ? lines.filter((l) => l.t !== "hunk") : lines;
  const shown = full ? body : body.slice(0, DIFF_COLLAPSE);
  // For a tier diff the ref pair ("origin/feat…HEAD") is noise — the group's own name is what
  // says the patch is scoped, and it's the name the reader just tapped under.
  const scope = v.tier ? TIER_META[v.tier].label : baseline(data) || "—";
  const sub = data && !bad ? `${scope} · +${data.add} −${data.del}` : path;
  // The basename alone is ambiguous in any repo with repeated leaf names (`app/[slug]/page.tsx`
  // vs `app/s/page.tsx`), so the header carries the directory too — dimmed and truncating, the
  // same treatment the file list uses.
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return html`
    <div class="screen files-view diff-view" ref=${rootRef}>
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (diffView.value = null)} aria-label="Back to session">‹</button>
        <span class="grow"
          ><span class="fl-path dv-name"
            >${data && data.status
              ? html`<span class=${"fl-badge " + (STATUS_CLASS[data.status] || "st-o")}>${data.status}</span>`
              : ""}<span class="fl-dir">${dir}</span><span class="fl-base">${base}</span></span
          ><span class="sub">${sub}</span
          >${data && data.orig && html`<span class="sub dv-rename">renamed from ${data.orig}</span>`}</span
        >
        ${ok &&
        html`<button
          class=${"hdrtoggle" + (wrap ? " on" : "")}
          aria-pressed=${wrap ? "true" : "false"}
          onClick=${() => setWrap(!wrap)}
        >
          wrap
        </button>`}
      </div>
      <div class="scroll" style="padding:0">
        ${!data && html`<div class="sub" style="padding:12px">loading…</div>`}
        ${data && data.offline && html`<div class="guard">Couldn't reach the bridge — diff not loaded.</div>`}
        ${data && data.error && html`<div class="guard">Couldn't load this file — it may have moved.</div>`}
        ${data && data.empty && html`<div class="guard">No changes vs ${data.base || "the base branch"}.</div>`}
        ${metaOnly && html`<div class="guard">Metadata-only change (file mode or rename) — no content diff.</div>`}
        ${data && data.binary && html`<div class="guard">Binary file — not shown.</div>`}
        ${data && data.tooLarge && html`<div class="guard">Diff too large to preview.</div>`}
        ${ok &&
        html`<div class=${"diffbody" + (wrap ? " wrap" : "") + (plain ? " plain" : "")}>
          ${shown.map((l, i) =>
            plain
              ? html`<div class="dl plain" key=${i}><span class="c">${l.s}</span></div>`
              : l.t === "hunk"
                ? html`<div class="dl hunk" key=${i}><span class="c">${l.s.replace(HUNK_RANGE, "")}</span></div>`
                : html`<div class=${"dl " + l.t} key=${i}>
                    <span class="g">${l.t === "add" ? "+" : l.t === "del" ? "−" : ""}</span>
                    <span class="c">${l.s}</span>
                  </div>`,
          )}
          ${!full &&
          body.length > DIFF_COLLAPSE &&
          html`<button class="loadfull" onClick=${() => setFull(true)}>Load full diff (${body.length} lines)</button>`}
        </div>`}
      </div>
    </div>
  `;
}

// The session branch's GitHub PR, at the top of the changed-files list — the exit from this
// glance surface to the real review surface (docs/adr/0001). Renders nothing when there's
// nothing to link (default branch, no GitHub remote, no gh), so it never becomes a dead row on
// the repos worked directly on main.
const PR_TONE = { open: "pr-open", draft: "pr-draft", merged: "pr-merged", closed: "pr-closed" };
// The PR's own LOC delta (GitHub's merge-base diff). Distinct from the changed-files totals,
// which include uncommitted and untracked work the PR hasn't seen.
const prLoc = (d) =>
  html`<span class="pr-loc"><span class="cadd">+${d.add}</span> <span class="cdel">−${d.del}</span></span>`;
function usePullRequest(sid) {
  // Same stale-while-revalidate as ChangesCard: last-known PR paints instantly, the
  // fetch replaces it (the /pr route itself revalidates behind its 60s freshness).
  const [d, setD] = useState(() => (sid && prDataCache.get(sid)) || null);
  useEffect(() => {
    setD((sid && prDataCache.get(sid)) || null);
    let stale = false;
    (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/pr`, { signal: slowTimeout() });
        if (!r.ok) return;
        const fresh = await r.json();
        boundedSet(prDataCache, sid, fresh);
        if (!stale) setD(fresh);
      } catch {
        // Unreachable bridge — the surrounding surfaces already report it; stay silent here.
      }
    })();
    return () => (stale = true);
  }, [sid]);
  return d && d.state !== "none" ? d : null;
}

function PrRow({ sid }) {
  const d = usePullRequest(sid);
  if (!d) return null;
  // Not pushed: no link to give, but say so — otherwise the absence reads as "no PR exists"
  // when the truth is "this work has never left your Mac".
  if (d.state === "local-only")
    return html`<div class="pr-row pr-inert">
      <span class="pr-chip pr-closed">local</span>
      <span class="pr-text">${d.branch} isn't pushed yet</span>
    </div>`;
  if (d.state === "no-pr")
    return html`<a class="pr-row" href=${d.compareUrl} target="_blank" rel="noreferrer">
      <span class="pr-chip pr-draft">no pr</span>
      <span class="pr-text">Open a pull request for ${d.branch}</span>
      <span class="pr-out">↗</span>
    </a>`;
  // One line: the title truncates, everything else is fixed-width. `reviewDecision` is
  // deliberately not shown — it would either wrap the row or eat the title.
  return html`<a class="pr-row" href=${d.url} target="_blank" rel="noreferrer">
    <span class=${"pr-chip " + PR_TONE[d.state]}>${d.state} #${d.number}</span>
    <span class="pr-text">${d.title}</span>
    ${prLoc(d)}
    <span class="pr-out">↗</span>
  </a>`;
}

// Full changed-files list pushed over the detail (the card's "view all" target). Same
// session-scoped /changes source, latest-modified first; tapping a row opens that file's diff.
function FilesView() {
  const open = filesView.value;
  const rev = transcript.value && transcript.value.rev;
  const [data, setData] = useState(null);
  const online = connected.value;
  const { rootRef } = useSwipeBack(() => (filesView.value = false), [open]);
  const sid = selectedId.value;
  // Never carry one session's file list into another — reset to the new session's
  // cached list (shared with ChangesCard). Declared before the fetch effect so it
  // runs first when `sid` changes.
  useEffect(() => setData((sid && changesDataCache.get(sid)) || null), [sid]);
  useEffect(() => {
    if (!open) return;
    let stale = false;
    (async () => {
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(sid)}/changes`, { signal: slowTimeout() });
        const d = r.ok ? await r.json() : { error: true };
        if (r.ok) boundedSet(changesDataCache, sid, d);
        if (!stale) setData(d);
      } catch {
        // Unreachable bridge: hold the last known list (see ChangesCard) and say so only
        // when there's nothing to hold.
        if (!stale) setData((prev) => (prev && prev.files ? prev : { offline: true }));
      }
    })();
    return () => (stale = true);
  }, [open, sid, rev, online]);
  if (!open) return null;
  const bad = data && (data.error || data.offline);
  const files = (data && data.files) || [];
  const tiers = (data && data.tiers) || [];
  const grouped = tiers.length > 0;
  const row = (f, tier) => html`<div
    class="changerow"
    role="button"
    tabindex="0"
    key=${(tier ? tier.key : "") + f.path}
    onClick=${() =>
      (diffView.value = { path: f.path, orig: f.orig, ...(tier ? { from: tier.from, to: tier.to, tier: tier.key } : {}) })}
  >
    ${fileLine(f)}
  </div>`;
  return html`
    <div class="screen files-view" ref=${rootRef}>
      <div class="subagent-head">
        <button class="iconbtn" onClick=${() => (filesView.value = false)} aria-label="Back to session">‹</button>
        <!-- Grouped: the baseline alone. Summing the tiers would DOUBLE-COUNT a file that was
             pushed and then edited again — it legitimately appears in two groups — and the
             group headers already carry the honest per-range counts. -->
        <span class="grow"
          ><span class="name">Changed files</span>${data &&
          !bad &&
          html`<span class="sub"
            >${grouped ? baseline(data) : `${files.length}${baseline(data) ? ` · ${baseline(data)}` : ""}`}</span
          >`}</span
        >
      </div>
      <div class="scroll">
        <${PrRow} sid=${sid} />
        ${!data && html`<div class="sub" style="padding:8px">loading…</div>`}
        ${data && data.offline && html`<div class="guard">Couldn't reach the bridge — list not loaded.</div>`}
        ${data && data.error && html`<div class="guard">No live repo for this session.</div>`}
        ${data && !bad && files.length === 0 && !grouped && html`<div class="guard">No file changes yet.</div>`}
        ${grouped
          ? tiers.map(
              (t) => html`<div class=${"tier " + TIER_META[t.key].tone} key=${t.key}>
                ${tierHead(t)}
                <div class="tier-body">${t.files.map((f) => row(f, t))}</div>
              </div>`,
            )
          : files.map((f) => row(f, null))}
      </div>
    </div>
  `;
}

function App() {
  if (loadingAuth.value) return html`<${Spinner} />`;
  if (!authed.value) return html`<${Unavailable} />`;
  const screen = showShell.value
    ? html`<${Shell} />`
    : showNewSession.value
    ? html`<${NewSession} />`
    : selectedId.value
      ? html`<${Detail} />`
      : showHistory.value
        ? html`<${History} />`
        : html`<${List} />`;
  // Bottom connectivity banner: a failed fetch (NO_RESPONSE) is the persistent
  // state (stays until a refresh succeeds); a dropped SSE socket is the transient one.
  const banner = PROTO_VARIANT.value !== "0" ? null : error.value === NO_RESPONSE ? NO_RESPONSE : !connected.value ? "reconnecting…" : null;
  return html`${screen}${banner && html`<div class="offline">${banner}</div>`}${!selectedId.value && html`<${ProtoBottomLine} />`}${!PROTO_SHOTS && html`<${ProtoBar} /><${ProtoGuide} />`}<${ActionSheet} /><${SessionSheet} /><${ConfigSheet} /><${AgentList} /><${SubagentView} /><${DiffView} /><${FilesView} /><${NoticeToast} /><${CopiedToast} /><${Lightbox} />`;
}

// A brief centered "✓ copied" pill, shown on any successful clipboard write.
// Combined model + effort picker (reached from /model, /effort, or the session sheet's
// current-values row). Options mirror Claude's own pickers. The current values are read from
// the pane-scraped statusline (transcript.model / .effort, arg keys); note "Default" reads as
// Opus on the statusline, so Opus is marked when Default is active. One tap applies ONE
// change and closes — the config route takes a single field per request, and Claude's own
// confirmation line is what the user reads next.
// Every option is an alias, never a versioned model id. Claude saves the arg verbatim as the
// new-session default, so a row like `claude-opus-5[1m]` pinned EVERY future session to the
// previous Opus from one tap; the aliases keep tracking the current version. Reaching an
// older version stays Claude's own picker, at the desk.
const MODEL_OPTS = [
  { key: "default", label: "Default", sub: "recommended · Opus 5.5 1M" },
  { key: "opus[1m]", label: "Opus", sub: "Opus 5.5 · 1M context" },
  { key: "fable", label: "Fable", sub: "Fable 5.2" },
  { key: "sonnet", label: "Sonnet", sub: "Sonnet 5.5" },
  { key: "haiku", label: "Haiku", sub: "Haiku 5.5" },
];
const EFFORT_OPTS = [
  { key: "low", label: "Low" },
  { key: "medium", label: "Med" },
  { key: "high", label: "High" },
  { key: "xhigh", label: "xHigh" },
  { key: "max", label: "Max" },
  { key: "ultracode", label: "Ultra" },
];

// "Opus · High" for the session sheet row. A session left on an older Opus — whose arg key is
// its full id, not an option — reads as its version. An unparsed value (statusline not
// rendering it) shows as "—".
function configLabel(t) {
  const m = t && t.model;
  const mo = MODEL_OPTS.find((o) => o.key === m);
  const ver = typeof m === "string" ? m.match(/^claude-opus-(\d+)(?:-(\d+))?/) : null;
  const model = mo ? mo.label : ver ? `Opus ${ver[1]}${ver[2] ? `.${ver[2]}` : ""}` : "—";
  const eo = EFFORT_OPTS.find((o) => o.key === (t && t.effort));
  return `${model} · ${eo ? eo.label : "—"}`;
}

function ConfigSheet() {
  if (!configSheet.value) return null;
  const close = () => (configSheet.value = false);
  const t = transcript.value;
  const curModel = t && t.model;
  const curEffort = t && t.effort;
  const apply = async (body) => {
    const sid = selectedId.value;
    close();
    const data = await actionJson(`/sessions/${encodeURIComponent(sid)}/config`, body);
    if (data && data.line) notify(data.line); // Claude's verbatim confirmation (states the scope)
  };
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheethead"><span class="name">Model · Effort</span></div>
          ${MODEL_OPTS.map(
            (o) => html`<button
              key=${o.key}
              class=${"cfgopt" + (o.key === curModel ? " current" : "")}
              onClick=${() => apply({ model: o.key })}
            >
              <span class="cfglabel">${o.label}${o.sub ? html`<span class="cfgsub">${o.sub}</span>` : ""}</span>
              ${o.key === curModel ? html`<span class="cfgmark">✓</span>` : ""}
            </button>`,
          )}
          <div class="sheethint">Switching model re-reads the whole conversation on Claude's next step: slower, more tokens.</div>
          <div class="snoozerow effortrow" role="group" aria-label="Reasoning effort">
            ${EFFORT_OPTS.map(
              (o) => html`<button
                key=${o.key}
                class=${o.key === curEffort ? "current" : ""}
                onClick=${() => apply({ effort: o.key })}
              >
                ${o.label}
              </button>`,
            )}
          </div>
          <div class="sheethint">Ultra is this session only; the rest also set the new-session default.</div>
          <button class="sheetcancel" onClick=${close}>Cancel</button>
        </div>
      </div>
    </div>
  `;
}

function NoticeToast() {
  if (!notice.value) return null;
  return html`<div class="notice-toast">${notice.value}</div>`;
}

function CopiedToast() {
  if (!copied.value) return null;
  return html`<div class="copied-toast">✓ copied</div>`;
}

// Resume sync: iOS suspends backgrounded tabs and standalone PWAs and tears down the SSE
// socket. On return to foreground, immediately re-fetch (HTTP works even if the stream is
// stale) and re-establish the stream if it isn't OPEN. Covers tab/PWA resume-from-memory;
// `pageshow` (persisted) covers iOS's bfcache-style restore. Cold relaunch is handled by boot.
// Opening/focusing the app means you're looking — dismiss any push notifications
// still sitting in the shade and clear the badge. getNotifications() lives on the SW
// registration; getRegistration() (not .ready, which hangs forever without a worker)
// so a non-PWA tab that never registered resolves undefined instead of blocking.
async function dismissNotifications() {
  if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (!reg) return;
    for (const n of await reg.getNotifications()) n.close();
  } catch {
    /* best-effort — the badge is already cleared above */
  }
}

// Foreground burst: for the first 30s after a resync, a stream that hasn't
// demonstrably opened is rebuilt every 4s. A waking Tailscale tunnel can
// black-hole traffic with no error delivered — the EventSource just sits
// CONNECTING — and the steady-state watchdog retries at most once per 40s,
// which reads as a frozen app. Decision logic is pure (shared/reconnect.js);
// this owns only the timer. resync() also stamps lastStreamActivity so the
// watchdog stays quiet for its full 40s window while the burst owns recovery
// — two uncoordinated timers would tear down each other's half-connected
// EventSource during exactly the window this exists to cover.
let burstTimer = null;
let burstStartedAt = 0;
function stopBurst() {
  clearInterval(burstTimer);
  burstTimer = null;
}
function startBurst() {
  stopBurst();
  burstStartedAt = Date.now();
  burstTimer = setInterval(() => {
    const act = burstAction({
      burstStartedAt,
      lastOpenAt,
      hidden: document.visibilityState !== "visible",
      now: Date.now(),
    });
    if (act === "stop") return stopBurst();
    connectStream();
  }, 4_000);
}

function resync() {
  if (!authed.value) return;
  // `away`: how long the app was backgrounded (null when the page never saw it hide).
  startWait("resume", { away: hiddenAt ? Date.now() - hiddenAt : null, screen: selectedId.value ? "session" : "home" });
  tick.value = Date.now(); // ages froze while the tab was hidden — catch them up first
  transcriptFresh.value = false; // pushes stopped while hidden — unconfirmed until re-synced
  protoListSince ||= Date.now(); // PROTOTYPE
  if (selectedId.value) protoTxSince ||= Date.now();
  stampStream(); // hold the 40s watchdog off — the burst owns recovery right now
  startBurst();
  // Foregrounding is ONE action now: rebuild the stream. The server's on-connect
  // snapshots (sessions + the re-subscribed transcript) replace the old three racing
  // refetches, so the first paint after a wake is already the current world.
  // ALWAYS rebuild — no readyState check: iOS can resume the page with the socket long
  // dead but no error ever delivered, so the EventSource still claims OPEN; gating on
  // readyState keeps that zombie and the app never hears another push.
  // The notification-tap check runs against the FRESH list: the on-connect snapshot
  // satisfies it (see pendingTapCheck in onmessage); if no snapshot lands within 2.5s
  // (connect failing/slow), fall back to a direct GET so a tap is never dropped.
  pendingTapCheck = true;
  setTimeout(() => {
    if (!pendingTapCheck) return;
    pendingTapCheck = false;
    refreshSessions().then(followNotificationTap);
  }, 2500);
  connectStream();
  if (openSubagent.value) refreshSubagent();
}
// Advance the age clock once a minute while the page is visible — the labels' finest
// unit is minutes, so anything faster is wasted renders. A backgrounded tab stops
// ticking; `resync` catches it up on return.
let tickTimer;
function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(() => (tick.value = Date.now()), 60_000);
}
function stopTick() {
  clearInterval(tickTimer);
  tickTimer = null;
}
startTick();

// Backgrounded/evicted: close the stream FIRST so the server's heartbeat stops
// touching this device's consumer marker on the lingering socket (iOS keeps it
// alive ~30s), then tell the bridge we're gone — pushes resume immediately
// instead of after the 40s staleness window. `resync` on return reopens the
// stream (re-touching the marker).
function sendGoodbye() {
  // Drop pending read clears: a suspended timer would fire on resume against the
  // pre-background list and could consume an ⚡ set while away. Runs on both the
  // visibilitychange-hidden path and the pagehide backstop; the resume resync's
  // payload re-arms for the open session once fresh data lands.
  for (const t of readTimers.values()) clearTimeout(t);
  readTimers.clear();
  stopBurst(); // the closed stream is deliberate — don't fight it from the background
  if (es) {
    es.close();
    es = null;
    streamDownAt ||= Date.now();
  }
  try {
    navigator.sendBeacon("/push/goodbye", DEVICE_ID);
  } catch {
    /* staleness fallback covers it */
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    startTick();
    resync();
  } else {
    stopTick();
    sendGoodbye();
  }
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) resync();
});
// iOS sometimes evicts without a visibilitychange — pagehide is the backstop.
window.addEventListener("pagehide", sendGoodbye);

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
  render(html`<${App} />`, document.getElementById("app"));
}

// Deep link from a push notification: ?s=<sessionId>. Once the first snapshot
// lands, open that session (if it exists) and drop the query so a refresh/back
// doesn't re-trigger it.
function applyDeepLink() {
  const id = new URLSearchParams(location.search).get("s");
  if (!id) return;
  if (sessions.value.some((s) => s.id === id)) open(id);
  window.history.replaceState(null, "", location.pathname); // bare `history` is the History-screen signal
}

// Push-tap handoff via the SW's cache (see stashTarget in sw.js). Only the COLD launch
// writes this — iOS never dispatches notificationclick to an already-running PWA — but it
// is the exact signal when it exists, so it's checked before the shade heuristic below.
// Consumed on boot AND on foreground: the SW may write the target after boot already ran
// (the launch races the notificationclick handler), so visibilitychange catches it too.
// Delete-on-read + a 2-min TTL keep a manual open from jumping to a stale tap.
async function takeStashedTap() {
  if (!("caches" in self)) return null;
  try {
    const cache = await caches.open("claude0-nav");
    const res = await cache.match("pending");
    if (!res) return null;
    await cache.delete("pending");
    const { sessionId, at } = await res.json();
    return sessionId && Date.now() - at <= 120_000 ? sessionId : null;
  } catch {
    return null; // cache unavailable — the shade diff still covers the warm case
  }
}

// Which sessions the bridge pushed to us lately (delete-on-read server-side).
// Deliberately NOT read from the service worker: iOS hands a warm-resumed page a
// stale CacheStorage snapshot, so a record the worker wrote seconds earlier reads
// back empty — measured on-device at 2.8s and again at 9s. The sender knows what
// it sent, and a network read has no cross-context storage semantics to go wrong.
async function takePushedRecord() {
  try {
    const r = await fetch(`/push/recent?device=${encodeURIComponent(DEVICE_ID)}`);
    if (!r.ok) return {};
    const { pushes } = await r.json();
    return pushes || {};
  } catch {
    return {}; // offline — nothing to attribute, so nothing moves
  }
}

// Foreground/boot: decide whether a notification tap brought us here, then open that
// session. Order is load-bearing — the tap signal IS the shade, so it must be read
// before dismissNotifications() closes everything. Both signals are consumed every
// time (even when the first one wins) so neither can go stale and fire later.
async function followNotificationTap() {
  const stashed = await takeStashedTap(); // cold launch: exact
  const pushed = await takePushedRecord();
  let tapped = null;
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (reg) {
      const shown = await reg.getNotifications();
      tapped = tapTarget(
        pushed,
        // Tags are `${sessionId}|${ts}` (unique per push, see sw.js) — strip to
        // the session id, which is what the pushed ledger is keyed by.
        shown.map((n) => (n.tag || "").split("|")[0]),
        Date.now(),
      );
    }
  } catch {
    /* no registration (plain tab) — the stashed path may still have a target */
  }
  const id = stashed || tapped;
  // Only navigate to a session the list can actually resolve: a tap attributed to an
  // ops alert's sentinel or a since-vanished session would open a paneless, sendless
  // detail view. Unknown id ⇒ stay put (the tap still counts as "looking": dismiss).
  const known = id && sessions.value.some((s) => s.id === id);
  if (known && selectedId.value !== id) open(id);
  else if (known) markRead(id); // already open — still consume the ⚡ this tap answered
  dismissNotifications(); // you're looking now — clear the shade + badge
}

// Stale-while-revalidate boot: iOS evicts the backgrounded page constantly, so the most
// common interaction — reopen after minutes — used to boot from a blank spinner. Paint
// the last-persisted list immediately and let the auth probe below reconcile: a fresh
// snapshot replaces it in place, and a 403 flips authed → the unavailable screen.
try {
  const saved = JSON.parse(localStorage.getItem("claude0-sessions") || "null");
  if (Array.isArray(saved) && saved.length) {
    rawSessions = saved; // overlays re-derive from the raw list — keep it in step
    sessions.value = saved;
    authed.value = true;
    protoListSince = Math.round(performance.timeOrigin); // PROTOTYPE: the snapshot is unconfirmed until the first list lands
    boot();
  }
} catch {
  /* corrupt/absent snapshot — normal spinner boot */
}

// From navigation start (a cold PWA launch) to a current session list; `snapshot`: the
// cached list painted first.
startWait("boot", { snapshot: authed.value }, Math.round(performance.timeOrigin));
let bootTimeout;
refreshRepos();
refreshSessions()
  .then(() => {
    clearTimeout(bootTimeout);
    if (authed.value) {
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
