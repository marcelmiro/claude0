// A session's screen: its header, thread, cards and composer.
import { useMemo, useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { landedSends, sendKey, withBangPrefix, isCompactCommand } from "/sync.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { html } from "./markup.js";
import {
  bubbleWidth,
  clarifying,
  deciding,
  decidingDialog,
  decidingQuestion,
  flash,
  flashKind,
  flashUndo,
  hiddenInterrupts,
  historySession,
  interruptRestore,
  lightbox,
  openSubagent,
  pendingImageSends,
  pendingSends,
  restoring,
  rewindFloor,
  searchJump,
  selectedId,
  sendOrder,
  sentBangs,
  sessionMenu,
  sessions,
  showAgents,
  tick,
  transcript,
  transcriptFresh,
} from "./state.js";
import { bangKey, commandBody, dialogSig, EDIT_TOOLS, isPromptTurn, isSlashCommand, sendLanded, upCountByIndex } from "./transcript.js";
import { attentionSessions, dotStyle, listTitle, parseTokenCount, shortMode, usageColor } from "./session-format.js";
import { back, gotoNextAttention, listUnconfirmedSince, open, refreshSubagent, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { lastTranscriptPushAt, streamLive } from "./stream.js";
import { restoreSession } from "./actions.js";
import { lpProps, lpStartCopyOnly } from "./press.js";
import { useSwipeBack } from "./swipe-back.js";
import { CompactingRow, RunningTool, Working } from "./turn.js";
import { Thread } from "./report.js";
import { foldAnchor } from "./state.js";
import { matchTop, reportBounds, topIn, topInset } from "./reading-position.js";
import { resolveSearchHit } from "./search-jump.js";
import { failedSends, reviewFrom } from "./failed-sends.js";
import { liveOwned, startsExchange } from "./exchanges.js";
import { ConnPill, RunningTag, SendingTag, ThreadSkeleton } from "./waiting.js";
import { ApprovalCard, DialogCard, HandoffCard, QuestionCard } from "./cards.js";
import { Composer, FailedSend, PendingComposer, SendNotice } from "./composer.js";
import { ChangesCard, PrCard } from "./files.js";
import { bgParts, workflowStalled } from "./agents.js";

// Detail's per-open record of whether the session was unread (`opened`).
/**
 * @typedef {{ unread: boolean, settled: boolean, fresh: boolean, returned: boolean, moved: boolean, shown: string | null | undefined }} Opened
 *   `shown`: the report the open position last went to
 * @typedef {NonNullable<typeof searchJump.value>} SearchJump
 * @typedef {{ partial: boolean, scrollHeight: number, start: number, card: Element | null, sending: boolean, report: string | undefined,
 *   matched: SearchJump | null, moved: boolean | undefined, figuresSized: number, top: number }} Paint what the last paint positioned the thread by
 */
/** @type {Opened} */
const OPENED = { unread: false, settled: false, fresh: false, returned: false, moved: false, shown: null };

export function Detail() {
  const t = transcript.value;
  const threadFresh = transcriptFresh.value; // read in render, so a return (it going false) re-renders Detail
  const review = reviewFrom.value?.id === selectedId.value ? reviewFrom.value : null;
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    review?.session ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  const missing = !!review && !session;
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
  const queued = t && (status === "running" || status === "waiting") ? withBangPrefix(t.queuedPending || [], sentBangs) : [];
  const landed = landedSends(displayTurns);
  // Queue entries count as landed too: the outlined queued bubble renders them, so the
  // optimistic copy of the same text must stand down.
  const queuedTexts = new Set(queued.map(sendKey));
  const hasLanded = (/** @type {string} */ key, /** @type {number} */ after) =>
    queuedTexts.has(sendKey(key)) || sendLanded(landed, key, after);
  // Claude queues an attachment send with its `[Image #N]`/`[File: …]` markers; the
  // optimistic bubble holds only the caption (and the images). While queued, that bubble
  // takes the queued look and the marker-prefixed queue entry stands down.
  const captionKey = (/** @type {string} */ text) => sendKey(stripAttachmentPrefix(text).trim());
  const imageSends = pendingImageSends.value.filter((e) => !sendLanded(landed, stripAttachmentPrefix(e.text).trim(), e.after));
  const imageCaptions = new Set(imageSends.map((e) => captionKey(e.text)));
  const queuedCaptions = new Set(queued.filter((q) => stripAttachmentPrefix(q) !== q).map(captionKey));
  const queuedShown = queued.filter((q) => stripAttachmentPrefix(q) === q || !imageCaptions.has(captionKey(q)));
  // A compaction in flight renders as one live card (CompactingRow), standing in
  // for both the /compact sent from here (until its summary lands) and the bridge's
  // `compacting`. A summary newer than the PreCompact means it already landed.
  const pendingCompact = pendingSends.value.find((p) => isCompactCommand(p.text) && !p.queued && !hasLanded(p.text.trim(), p.after));
  const compactingSince = t && t.compactingSince ? Date.parse(t.compactingSince) : null;
  const lastSummaryAt = Math.max(0, ...displayTurns.filter((x) => x.compactSummary && x.at).map((x) => Date.parse(x.at ?? "")));
  const compactingLive = !!(t && t.compacting && !(compactingSince && lastSummaryAt >= compactingSince)) || !!pendingCompact;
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
    optimisticHide || !t || !t.dialog || (dd && dd.id === selectedId.value && dd.sig === dialogSig(t.dialog)) ? null : t.dialog;
  // Only terminal dialogs occupy the dock. A question or approval ends the report.
  const decision = questions || approval;
  const blocked = decision || dialog;
  // The thread's live row stands in for the running-tool and working rows while the
  // current turn sits in its last exchange.
  const sending =
    pendingSends.value.some((p) => p.fresh && p !== pendingCompact && !hasLanded(bangKey(p.text), p.after)) ||
    pendingImageSends.value.some((p) => p.fresh);
  const ownsLive = liveOwned(
    displayTurns,
    {
      status,
      asked: !!decision,
      dialog: !!dialog,
      compacting: compactingLive,
      sending,
      pendingId: t && t.pendingTool ? t.pendingTool.toolUseId : undefined,
    },
    isPromptTurn,
  );
  // The in-flight tool's own chip renders live once its tool_use record is in the thread;
  // until then a stand-in chip (RunningTool) holds its place at the bottom.
  const liveInThread =
    !!(t && t.pendingTool) &&
    displayTurns.some((turn) => (turn.content || []).some((b) => b.type === "tool_use" && b.id === t.pendingTool?.toolUseId));
  // An archived session has no live pane: sends/answers would fail with `no-pane`. When it's
  // not actually blocked (discovery can mislabel a live blocked session as archived — those
  // stay answerable), lock the composer and show a standing notice instead of a dead end.
  const archived = status === "archived" && !blocked;

  // Swipe-right-to-go-back translates the whole Detail screen (rootRef) back to the list.
  const { rootRef } = useSwipeBack(back);
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null)); // the thread is the ONLY scroll region (app-shell layout)
  const follow = useRef(true); // auto-scroll only while the user is near the bottom
  const [showJump, setShowJump] = useState(false); // floating "jump to latest" button
  const hideJump = useRef(/** @type {number | undefined} */ (undefined)); // pending timer that hides it after reaching the bottom
  const lastId = useRef(/** @type {string | null} */ (null));
  const search = searchJump.value?.id === selectedId.value ? searchJump.value : null;
  const retry = useRef(/** @type {((message: import("./failed-sends.js").FailedSend) => void) | null} */ (null));
  const failures = failedSends.value.filter((m) => m.sid === selectedId.value && !m.retrying);
  const reviewing = !!review || failures.length > 0;
  const searchHit = useMemo(() => (t && !t.partial && search && !floor ? resolveSearchHit(turns, search) : null), [t, search, floor]);
  const finished = !compactingLive && !blocked && !sending && status !== "running" && status !== "waiting";

  // Thread window: a long thread draws only its newest turns (all of them took ~300ms of
  // frozen main thread at 2,400 turns), and grows upward as the reader nears the top.
  // `from` is an absolute turn index, so turns arriving at the bottom never pull turns out
  // from above someone reading history. It is set when a full copy shows, set again on the
  // first bridge-confirmed copy (the cached copy painted at open can be far behind) unless
  // the reader grew it or scrolled up, and clamped for good when a rewind shrinks the branch.
  const win = useRef(
    /** @type {{ id: string | null, from: number, fresh: boolean, grown: boolean }} */ ({ id: null, from: 0, fresh: false, grown: false }),
  );
  const gap = useRef(/** @type {{ search: SearchJump | null, from: number, to: number } | null} */ (null));
  const filledAbove = useRef(false);
  const [, setWinGrown] = useState(0);
  if (!searchHit || gap.current?.search !== search) gap.current = null;
  if (t && !t.partial) {
    const newest = Math.max(0, keepTurns - THREAD_WINDOW);
    const w = win.current;
    if (w.id !== selectedId.value) win.current = { id: selectedId.value, from: newest, fresh: transcriptFresh.value, grown: false };
    // Re-anchoring moves the start later, removing turns above — only safe while pinned to the bottom.
    else if (!w.fresh && transcriptFresh.value)
      win.current = { ...w, from: w.grown || !follow.current ? Math.min(w.from, newest) : newest, fresh: true };
    else if (w.from > newest) w.from = newest;
    if (searchHit && searchHit.index < win.current.from) {
      // Keep the match and the live tail mounted. A match years back shouldn't
      // require laying out every intervening exchange to show its first frame.
      const from = searchHit.index + THREAD_WINDOW;
      if (from + THREAD_WINDOW < win.current.from) gap.current = { search, from, to: win.current.from };
      win.current.from = searchHit.index;
      win.current.grown = true;
    }
  }
  let start = t && !t.partial && win.current.id === selectedId.value ? win.current.from : 0;
  // Never split an exchange: the window starts at a prompt (its work folds to one row, so
  // a long one costs nothing until opened).
  while (start > 0 && !startsExchange(turns[start], isPromptTurn)) start--;
  const skip = gap.current;
  if (skip) {
    skip.to = Math.min(skip.to, keepTurns - THREAD_WINDOW);
    while (skip.from < skip.to && !startsExchange(turns[skip.from], isPromptTurn)) skip.from++;
    while (skip.to > skip.from && !startsExchange(turns[skip.to], isPromptTurn)) skip.to--;
    if (skip.to <= skip.from || !searchHit || searchHit.index >= skip.from) gap.current = null;
  }
  function fillGap() {
    const el = scrollRef.current;
    const marker = el?.querySelector(".thread-gap");
    if (!el || !marker || !skip || gap.current !== skip) return;
    filledAbove.current = topIn(el, marker) < el.scrollTop + el.clientHeight / 2;
    if (filledAbove.current) skip.to -= THREAD_WINDOW_STEP;
    else skip.from += THREAD_WINDOW_STEP;
    setWinGrown((n) => n + 1);
  }
  // Grow only once scrolling has paused: the growth rewrites scrollTop to keep the reader's
  // place, which would stop a fling or cut short a prev-prompt smooth scroll mid-way.
  const lastScrollAt = useRef(0);
  function showEarlier() {
    const quiet = Date.now() - lastScrollAt.current;
    if (quiet < SCROLL_SETTLE_MS) return void setTimeout(showEarlier, SCROLL_SETTLE_MS - quiet);
    const from = Math.max(0, start - THREAD_WINDOW_STEP);
    if (win.current.id !== selectedId.value || from >= win.current.from) return; // switched away, or a stale retry
    win.current.from = from;
    win.current.grown = true;
    setWinGrown((n) => n + 1);
  }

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
  // What the thread's footer reads as "Waiting on background tasks": everything live but services.
  const waitedOn = [
    ...[...workflowsLive, ...bgp.scripts.filter((sc) => !sc.service)].map((sc) => ({
      id: sc.toolUseId,
      at: Date.parse(sc.launchedAt || ""),
    })),
    ...agents.filter((a) => a.status === "running").map((a) => ({ at: Date.parse(a.startedAt || "") })),
  ];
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

  // Allow slack while following live output. A reading or decision target needs
  // an exact position, even if it happens to be close to the end.
  const lastTop = useRef(0); // scrollTop at the last syncFloat, to tell an upward scroll
  const reading = useRef(/** @type {ReturnType<typeof reportBounds>} */ (null));
  const showOnScroll = useRef(false);
  // Only a session opened unread starts at its newest reply. Per open, or per return to it.
  const opened = useRef({ ...OPENED });
  const [jumpLabel, setJumpLabel] = useState("");
  /** @param {HTMLElement} el */
  function updateJump(el) {
    const mark = searchHit && (el.querySelector(".search-mark") || el.querySelector(".search-target"));
    if (!mark) return setJumpLabel("");
    const box = el.getBoundingClientRect();
    const pos = mark.getBoundingClientRect();
    setJumpLabel(pos.bottom < box.top ? "↑ Match" : pos.top > box.bottom ? "↓ Match" : "");
  }
  function jumpWithinThread() {
    showOnScroll.current = false;
    setShowJump(false);
    const el = scrollRef.current;
    const mark = el && (el.querySelector(".search-mark") || el.querySelector(".search-target"));
    if (el && mark) el.scrollTop = matchTop(el, mark);
  }
  function showDecision() {
    const el = scrollRef.current;
    const card = el?.querySelector(".decision");
    if (!el || !card) return;
    showOnScroll.current = false;
    setShowJump(false);
    el.scrollTop = topIn(el, card) - topInset(el);
    follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 2;
  }
  /** @param {boolean | null} [scrolled] */
  function syncFloat(scrolled = false) {
    const el = scrollRef.current;
    if (!el) return;
    updateJump(el);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < (reading.current || decision || searchHit ? 2 : 80);
    // Only scrolling UP stops following. Content that grows between a pin and its scroll
    // event (an image decoding, a card landing) also reads as "off the bottom", and unpinning
    // on that stranded a session opened from its stale cached copy at the old last message.
    if (atBottom) follow.current = true;
    else if (el.scrollTop < lastTop.current) follow.current = false;
    lastTop.current = el.scrollTop;
    // Off the bottom the buttons sit over the text's right edge: they show while the
    // reader scrolls and fade once they stop, never on arrival or on content growth.
    if (!follow.current) {
      if (!scrolled || !showOnScroll.current) return;
      setShowJump(true);
      clearTimeout(hideJump.current);
      hideJump.current = setTimeout(() => {
        hideJump.current = undefined;
        setShowJump(false);
      }, 1800);
    } else if (showJump && !hideJump.current) {
      hideJump.current = setTimeout(() => {
        hideJump.current = undefined;
        setShowJump(false);
      }, 3000);
    }
  }
  useEffect(() => () => clearTimeout(hideJump.current), []);

  // Tap the floating button: smooth-scroll to the newest message. Don't pre-arm follow or
  // force a state change here — the post-render effect snaps `scrollTop = scrollHeight`
  // instantly whenever follow is true, which races this smooth scroll and causes the
  // flicker. syncFloat re-arms follow and fades the button out on its own as we land.
  function jumpToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    showOnScroll.current = false;
    el.scrollTo({ top: el.scrollHeight, behavior: search ? "instant" : "smooth" });
  }

  // Prev/next-prompt navigation: scroll to the user message just above (dir -1) or below
  // (dir +1) the current viewport top. Offsets are measured live from the DOM so they stay
  // correct as bubbles grow/shrink. At the ends it clamps — first prompt / thread bottom.
  /** @param {number} dir */
  function jumpPrompt(dir) {
    const el = scrollRef.current;
    if (!el) return;
    const cTop = el.getBoundingClientRect().top;
    const tops = [...el.querySelectorAll(".bubble.user:not(.pending, .sending .bubble)")].map(
      (b) => el.scrollTop + b.getBoundingClientRect().top - cTop,
    );
    if (!tops.length && start === 0) return;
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
      // No earlier prompt drawn but the window holds more: go to its top, which grows it.
      target = prev.length ? prev[prev.length - 1] : start > 0 ? pad + GAP : tops[0];
    } else {
      const next = tops.find((y) => y > ref + 4);
      target = next != null ? next : el.scrollHeight;
    }
    el.scrollTo({ top: Math.max(0, target - pad - GAP), behavior: "smooth" });
  }

  // Assistant bubbles' content width, which sizes their markdown tables (table-layout.js).
  // A probe bubble filled past its max-width reads the cap the CSS gives it; re-read when
  // the thread's width changes (rotation, iPad split view). Before paint, so a thread's
  // first frame already has its tables in their final form.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => {
      const probe = document.createElement("div");
      probe.className = "turn";
      probe.style.cssText = "height:0;overflow:hidden";
      probe.innerHTML = `<div class="bubble assistant md">${"x ".repeat(400)}</div>`;
      el.appendChild(probe);
      const b = /** @type {HTMLElement} */ (probe.firstElementChild);
      const cs = getComputedStyle(b);
      const w = Math.floor(b.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
      probe.remove();
      if (w > 0) bubbleWidth.value = w;
    };
    read();
    let last = el.clientWidth;
    const resized = new ResizeObserver(() => {
      if (el.clientWidth === last) return;
      last = el.clientWidth;
      read();
    });
    resized.observe(el);
    return () => resized.disconnect();
  }, []);

  // Resolve the opening target before paint. A tail slice, a cached copy and a
  // confirmed thread can all arrive in succession during the same open.
  const prevPaint = useRef(/** @type {Paint | null} */ (null));
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (lastId.current !== selectedId.value) {
      lastId.current = selectedId.value;
      prevPaint.current = null;
      opened.current = { ...OPENED };
      showOnScroll.current = false;
      follow.current = true;
      clearTimeout(hideJump.current);
      hideJump.current = undefined;
      setShowJump(false); // a new session opens at the bottom: no lingering controls
    }
    const prev = prevPaint.current;
    // The saved list painted at a cold open can predate the turn that made the session
    // unread, so the flag is read from confirmed lists until the thread is confirmed too
    // or the reader scrolls. Once the session works again, its next reply opens at the end.
    // A foreground or a re-tap (`resync`, `open`) unconfirms the open thread: a return to it,
    // which waits for the confirmed thread (the one on screen is the one you left) and moves
    // only to a newly unread reply.
    if (opened.current.fresh && !threadFresh) opened.current = { ...OPENED, returned: true, shown: opened.current.shown };
    const o = opened.current;
    o.fresh = threadFresh;
    if (!o.settled) {
      // `o.moved`: a reader's scroll since the open or the return.
      const left = o.moved && !follow.current;
      if (!left && session?.unread && !listUnconfirmedSince && (!o.returned || threadFresh)) o.unread = true;
      o.settled = left || (!listUnconfirmedSince && threadFresh);
    } else if (!finished) {
      o.unread = false;
      o.returned = false;
    }
    const report = o.unread && finished && t && !t.partial && !search && !reviewing ? reportBounds(el) : null;
    reading.current = report;
    const card = el.querySelector(".decision");
    const mark = searchHit && (el.querySelector(".search-mark") || el.querySelector(".search-target"));
    // The cached thread can be several replies behind. A fresh copy may replace
    // its opening position until the reader moves, even on a tall card/report.
    const opening = follow.current || !prev?.moved;
    if (mark && prev?.matched !== search) {
      follow.current = false;
      el.scrollTop = matchTop(el, mark);
    } else if (opening && card && card !== prev?.card && !mark) {
      showDecision();
    } else if (
      (opening || o.returned) &&
      report &&
      ((report.report !== prev?.report && report.report !== o.shown) ||
        (report.report === prev?.report && figuresSized !== prev?.figuresSized && !prev?.moved))
    ) {
      follow.current = false;
      el.scrollTop = report.start;
    } else if (follow.current || (opening && !o.returned && !mark && !card && !report) || (sending && !prev?.sending)) {
      follow.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (prev && ((prev.partial && t && !t.partial) || start < prev.start || filledAbove.current)) {
      // The full branch just replaced a tail slice, or the window grew upward, prepending
      // history above the viewport — offset by the height delta so the turn being read doesn't move.
      el.scrollTop += el.scrollHeight - prev.scrollHeight;
    }
    filledAbove.current = false;
    if (report) o.shown = report.report; // a return must not take the reply it left as new
    prevPaint.current = {
      partial: !!t?.partial,
      scrollHeight: el.scrollHeight,
      start,
      card,
      sending,
      report: report?.report,
      matched: mark ? search : null,
      moved: prev?.moved,
      figuresSized,
      top: el.scrollTop,
    };
    // Recompute button visibility after the DOM settles (new content can push us off the
    // bottom without firing a scroll event), so the controls don't lag behind streaming.
    syncFloat();
  });

  // An illustrated reply's figures take their height once its image sizes arrive (aria-busy
  // clears). Re-render then, so the opening position above measures the full report and
  // re-applies its start while the reader hasn't moved; the render lands before the size
  // observer below would pin the thread to the bottom.
  const [figuresSized, setFiguresSized] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sized = new MutationObserver(() => setFiguresSized((n) => n + 1));
    sized.observe(el, { subtree: true, attributeFilter: ["aria-busy"] });
    return () => sized.disconnect();
  }, []);

  // The thread also changes size without a Detail render: the changes card's fetch landing
  // (its first element is a new child, so no observed box resizes), an image decoding, a
  // burst expanding, the dock growing from the composer's own state. Keep the bottom pinned
  // through those too.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Only a height change re-pins: the working row's dots resize its width several times a
    // second, which would yank back a reader still inside the 80px follow slack.
    let size = "";
    const pin = () => {
      const now = `${el.scrollHeight} ${el.clientHeight}`;
      if (now === size) return;
      size = now;
      const prev = prevPaint.current;
      // A fold toggle keeps its header where it was (anchorFold); one in the subagent overlay
      // isn't in this scroller, so it never moves the thread underneath.
      if (foldAnchor.el && Date.now() < foldAnchor.until && el.contains(foldAnchor.el)) {
        follow.current = false;
        el.scrollTop += foldAnchor.el.getBoundingClientRect().top - foldAnchor.top;
        return;
      }
      if (follow.current) {
        el.scrollTop = el.scrollHeight;
        if (prev) prev.top = el.scrollTop; // the pin's own scroll is no reader moving
      } else if (prev?.card && !prev.moved && !prev.matched) {
        // File and PR counts can arrive after a tall decision has been positioned.
        el.scrollTop = topIn(el, prev.card) - topInset(el);
        prev.top = el.scrollTop;
      }
      if (reading.current) reading.current = reportBounds(el);
    };
    // `.turnlist` is `display: contents` (no box of its own), so its turns are watched directly.
    const list = el.querySelector(":scope > .turnlist");
    const resized = new ResizeObserver(pin);
    const watch = () => {
      resized.disconnect();
      for (const box of [el, ...el.children, ...(list ? list.children : [])]) resized.observe(box, { box: "border-box" });
    };
    const added = new MutationObserver(() => {
      watch();
      pin();
    });
    watch();
    added.observe(el, { childList: true });
    if (list) added.observe(list, { childList: true });
    return () => {
      resized.disconnect();
      added.disconnect();
    };
  }, []);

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
  const changes = !archived && html`<${ChangesCard} key=${selectedId.value} /><${PrCard} key=${`pr${selectedId.value}`} />`;
  const beforeLive = decision && ownsLive;
  return html`
    <div
      class="screen detail"
      ref=${rootRef}
    >
      <div
        class="scroll thread"
        ref=${scrollRef}
        onTouchMove=${() => (showOnScroll.current = true)}
        onWheel=${() => (showOnScroll.current = true)}
        onScroll=${() => {
          lastScrollAt.current = Date.now();
          const prev = prevPaint.current;
          const el = scrollRef.current;
          const moved = prev && el && Math.abs(el.scrollTop - prev.top) > 1;
          if (moved) {
            prev.moved = true;
            opened.current.moved = true;
            prev.top = el.scrollTop;
          }
          syncFloat(moved);
        }}
      >
        ${!t && html`<${ThreadSkeleton} />`}
        ${t && t.partial && html`<div class="tail-loading">loading earlier messages…</div>`}
        ${start > 0 && html`<${EarlierTurns} root=${scrollRef} onNear=${showEarlier} key=${start} />`}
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
          /** @param {number} from @param {number} to */
          function thread(from, to) {
            const items = [];
            for (let i = from; i < Math.min(turns.length, to); i++) if (!hiddenIdx.has(i)) items.push({ turn: turns[i], i });
            return html`<${Thread}
                items=${items}
                live=${to === keepTurns && ownsLive}
                beforeLive=${beforeLive && changes}
                searchHit=${searchHit}
                background=${to === keepTurns ? waitedOn : null}
                needsYou=${!!blocked}
                upBy=${upByIndex}
                editAfter=${editAfter}
                partial=${!!(t && t.partial)}
              />`;
          }
          if (!gap.current || !skip) return thread(start, keepTurns);
          return html`${thread(start, skip.from)}
            <${EarlierTurns} root=${scrollRef} onNear=${fillGap} key=${`${skip.from}:${skip.to}`} gap />
            ${thread(skip.to, keepTurns)}`;
        })()}</div>
        ${compactingLive && !blocked && html`<${CompactingRow} since=${compactingFrom} />`}
        ${[
          // Queue entries and optimistic sends in one list, in the order they were sent from
          // here (`sendOrder`): during a compaction a prompt stays an optimistic bubble while a
          // `!cmd` sent after it reaches the server queue, and two separate lists showed them
          // in the wrong order. Entries sent from elsewhere sort first.
          ...queuedShown.map((text, i) => ({
            at: sendOrder.get(bangKey(text)) || 0,
            el: text.trim().startsWith("!")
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
              </div>`,
          })),
          ...pendingSends.value
            .filter((p) => p !== pendingCompact && !hasLanded(bangKey(p.text), p.after))
            .map(({ text, queued, deliveredAt, sentAt, ackMs }, i) => ({
              at: sendOrder.get(bangKey(text)) || Infinity,
              el:
                // A `!cmd` echo renders as the bash command bubble (no output yet) so the
                // optimistic bubble matches the folded turn it retires into.
                // Once delivered it renders as running (the live tool chip's mint frame, full opacity).
                // Queued ones take the queued look, exactly as a `queuedPending` entry renders.
                // A prompt goes solid once the bridge confirms it reached the pane (`ackMs`).
                text.trim().startsWith("!")
                  ? html`<div
                  class=${`bang-cmd ${queued ? "queued" : deliveredAt ? "running" : "pending"}`}
                  key=${`p${i}`}
                  ...${lpProps(lpStartCopyOnly(text))}
                >
                  <span class="glyph">!</span>${text.trim().slice(1)}
                  ${
                    queued
                      ? html`<div class="queuedtag">queued</div>`
                      : deliveredAt
                        ? html`<${RunningTag} since=${deliveredAt} />`
                        : html`<${SendingTag} since=${sentAt} />`
                  }
                </div>`
                  : html`<div
                  class=${`bubble user ${queued ? "queued" : deliveredAt || ackMs != null ? "" : "pending"}`}
                  key=${`p${i}`}
                  ...${lpProps(lpStartCopyOnly(text))}
                >${isSlashCommand(text) ? commandBody(text) : text}${
                  queued
                    ? html`<div class="queuedtag">queued</div>`
                    : !deliveredAt && ackMs == null && html`<${SendingTag} since=${sentAt} />`
                }</div>`,
            })),
        ]
          .sort((x, y) => x.at - y.at)
          .map((x) => x.el)}
        ${imageSends.map(
          // Laid out like the landed turn (Turn), faded as a whole while sending: the caption
          // is the same stripped text the landing match uses, the file names the bridge saves under.
          (entry, i) => {
            const caption = stripAttachmentPrefix(entry.text).trim();
            const isQueued = queuedCaptions.has(captionKey(entry.text));
            const tag = isQueued ? html`<div class="queuedtag">queued</div>` : html`<${SendingTag} />`;
            return html`<div class=${`turn ${isQueued ? "" : "sending"}`} key=${`pi${i}`}>
              ${entry.urls.map((u) => html`<div class="himg" key=${u}><img src=${u} alt="image" onClick=${() => (lightbox.value = u)} /></div>`)}
              ${(entry.files || []).map((n) => html`<div class="imgmark" key=${n}>📎 ${n}</div>`)}
              ${
                caption
                  ? html`<div class=${`bubble user ${isQueued ? "queued" : ""}`} ...${lpProps(lpStartCopyOnly(entry.text))}>${caption}${tag}</div>`
                  : html`<div class=${isQueued ? "queued" : ""}>${tag}</div>`
              }
            </div>`;
          },
        )}
        ${!ownsLive && t && t.pendingTool && !blocked && !liveInThread && html`<${RunningTool} tool=${t.pendingTool} />`}
        ${!ownsLive && t && status === "running" && !blocked && !t.pendingTool && !compactingLive && html`<${Working} since=${t.lastPromptAt} />`}
        ${!beforeLive && changes}
        ${!archived && session && html`<${HandoffCard} key=${`handoff-${session.id}`} current=${session.inbox?.handoff} sessionId=${session.id} />`}
        ${failures.map(
          (m) => html`<${FailedSend}
          key=${m.id}
          message=${m}
          retry=${retry}
          disabled=${blocked || archived || !session}
          landed=${(m.items.length && queuedCaptions.has(captionKey(m.text))) || hasLanded(m.items.length ? stripAttachmentPrefix(m.text).trim() : bangKey(m.text), m.after)}
        />`,
        )}
        ${
          review?.from &&
          html`<button class="failure-back" onClick=${() => review.from && open(review.from)}>
          ‹ Back to ${review.title}
        </button>`
        }
        ${
          questions
            ? html`<${QuestionCard}
                key=${`${selectedId.value}:${t?.pendingTool?.toolUseId || questions[0].question}`}
                questions=${questions}
                toolUseId=${t?.pendingTool?.toolUseId}
                onResize=${showDecision}
              />`
            : approval && html`<${ApprovalCard} key=${approval.tool_use_id} approval=${approval} onResize=${showDecision} />`
        }
      </div>
      <div class="dock">
        <div class="dockbtns">
          ${
            displayTurns.filter(isPromptTurn).length >= 2 &&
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
          </div>`
          }
          <button
            class=${`scrollbtn${showJump && !search ? " show" : ""}`}
            onClick=${jumpToBottom}
            aria-label="Scroll to latest"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
        </div>
        <div class=${"dock-inner" + (dialog && !decision ? " card" : "")}>
          ${missing && html`<div class="flash archived">${review.notice || "Session unavailable for retry."}</div>`}
          ${
            archived
              ? session && (session.restorable === "yes" || session.restorable === "relocated")
                ? html`<div class="flash archived restore-row">
                  <button
                    class="primary restore-btn"
                    disabled=${restoring.value}
                    onClick=${restoreSession}
                  >
                    ${
                      restoring.value
                        ? "Restoring…"
                        : session.restorable === "relocated"
                          ? `⟲ Restore in ${session.repo}`
                          : "⟲ Restore session"
                    }
                  </button>
                  ${
                    session.restorable === "relocated" &&
                    !flash.value &&
                    html`<span class="restore-note">worktree gone — resumes in the base repo</span>`
                  }
                  ${flash.value && html`<span class="restore-err">${flash.value}</span>`}
                </div>`
                : session && session.restorable === "no"
                  ? html`<div class="flash archived">Repo folder is gone — readable, but nowhere to restore.</div>`
                  : html`<div class="flash archived">Archived — resume from your Mac to continue this session.</div>`
              : flash.value &&
                html`<div class=${"flash" + (flashKind.value ? ` ${flashKind.value}` : "")}>
                ${flash.value}
                ${
                  flashKind.value === "notice" &&
                  flashUndo.value &&
                  html`<button
                  class="flashundo"
                  onClick=${() => {
                    const undo = flashUndo.value;
                    flash.value = "";
                    flashUndo.value = null;
                    undo?.();
                  }}
                >Undo</button>`
                }
              </div>`
          }
          ${
            search &&
            html`<div class="search-nav">
            <button onClick=${back}>‹ Results</button>
            ${
              jumpLabel
                ? html`<button class="match-jump" onClick=${jumpWithinThread}>${jumpLabel} · ${search.query}</button>`
                : html`<span>${search.query}</span>`
            }
            <button onClick=${jumpToBottom}>Latest ⌄</button>
          </div>`
          }
          <${SendNotice} />
          <div class="navbar">
            <button class="iconbtn" onClick=${back} aria-label=${search ? "Back to results" : "Back to sessions"}>‹</button>
            <div class="navtitle">
              ${session && html`<span class="dot" style=${dotStyle(session)}></span>`}
              <span class="navname">${session ? listTitle(session) : "session"}</span>
              ${
                percent != null &&
                html`<span class="navctx" style=${`color:${usageColor(tokens ?? 0)}`} title=${`${percent}% of the context window`}
                >${percent}%</span
              >`
              }
              ${mode && !/auto/i.test(mode) && html`<span class="modebadge">${shortMode(mode)}</span>`}
              <${ConnPill} />
            </div>
            <!-- Right-aligned cluster, most changeable first: an item only moves when something
                 to its right changes, so ⚡ (driven by other sessions) leads and ⋯ stays put. -->
            ${
              otherAttention > 0 &&
              html`<button class="attn" onClick=${gotoNextAttention} aria-label="Next session needing attention">
              ⚡ ${otherAttention} ›
            </button>`
            }
            ${
              (agents.length > 0 || activeWork > 0 || bgp.ended.length > 0) &&
              html`<button
              class="agentspill${shownLive > 0 ? "" : " archive"}"
              onClick=${() => (showAgents.value = true)}
              aria-label=${`Background work: ${pillLabel}`}
              aria-haspopup="dialog"
              aria-expanded=${showAgents.value}
            >
              ${
                shownLive > 0
                  ? html`${
                      workflowsLive.length > 0 &&
                      html`<span class="slot">🧩<span class="run${workflowsStalled > 0 ? " stalled" : ""}">${workflowsLive.length}</span></span>`
                    }${runningAgents > 0 && html`<span class="slot">🤖<span class="run">${runningAgents}</span></span>`}${
                      waits > 0 && html`<span class="slot">⏳<span class="run">${waits}</span></span>`
                    }${services > 0 && html`<span class="slot">◉<span class="run">${services}</span></span>`}`
                  : html`<span class="slot">${agents.length > 0 ? "🤖" : "🧩"}</span>`
              }<span class="more" aria-hidden="true">+</span>
            </button>`
            }
            ${
              session &&
              html`<button
              class="iconbtn morebtn"
              onClick=${() => (sessionMenu.value = session)}
              aria-label="Session actions"
            >
              ⋯
            </button>`
            }
          </div>
          ${
            decision
              ? html`<${PendingComposer} question=${!!questions} />`
              : dialog
                ? html`<${DialogCard} dialog=${dialog} />`
                : html`<${Composer} disabled=${archived || missing} status=${status} retry=${retry} />`
          }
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
const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const THREAD_WINDOW = 100; // turns drawn on open
const THREAD_WINDOW_STEP = 200; // turns added each time the reader nears the top
const SCROLL_SETTLE_MS = 150;

// An empty trigger above a windowed thread: grows the window once it comes within ~600px
// of view, so scrolling up rarely reaches the top of what's drawn. Keyed by the window start — a fresh observer per
// growth step keeps growing while the reader is still near the top.
/** @param {{ root: import("preact").RefObject<HTMLElement | null>, onNear: () => void, gap?: boolean }} props */
function EarlierTurns({ root, onNear, gap = false }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  useEffect(() => {
    if (!ref.current || !root.current) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && onNear(), {
      root: root.current,
      rootMargin: gap ? "600px 0px" : "600px 0px 0px 0px",
    });
    io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  return html`<div class=${gap ? "earlier-turns thread-gap" : "earlier-turns"} ref=${ref}></div>`;
}
