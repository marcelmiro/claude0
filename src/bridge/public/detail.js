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
import { attentionSessions, dotStyle, listTitle, plural, shortMode, usageColor } from "./session-format.js";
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
  const threadFresh = transcriptFresh.value; // read in render, so its change re-renders Detail
  const review = reviewFrom.value?.id === selectedId.value ? reviewFrom.value : null;
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    review?.session ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  const missing = !!review && !session;
  const status = session ? session.status : "";
  const turns = t ? t.turns : []; // the full branch: Claude's /rewind picker counts over it
  // The turns before the rewound message, until the resend lands. upCount/canCode still use the full
  // branch, since Claude's picker is un-rewound until then, so a second rewind targets correctly.
  const floor = rewindFloor.value;
  const keepTurns = floor ? floor.keepTurns : turns.length;
  const displayTurns = floor ? turns.slice(0, keepTurns) : turns;
  // On an idle session a surviving queue entry is a stale leftover, not something about to run.
  const queued = t && (status === "running" || status === "waiting") ? withBangPrefix(t.queuedPending || [], sentBangs) : [];
  // applyTranscript sets the transcript before it drops the bubble from pendingSends, so without this
  // a just-sent message shows twice for a render. From displayTurns, so a rewound-then-resent message
  // still shows as a pending bubble.
  const landed = landedSends(displayTurns);
  // Queue entries count as landed: the queued bubble shows them.
  const queuedTexts = new Set(queued.map(sendKey));
  const hasLanded = (/** @type {string} */ key, /** @type {number} */ after) =>
    queuedTexts.has(sendKey(key)) || sendLanded(landed, key, after);
  // Claude queues an attachment send with its `[Image #N]`/`[File: …]` markers; the optimistic bubble
  // holds only the caption and the images. While queued, that bubble takes the queued look and the
  // queue entry isn't drawn.
  const captionKey = (/** @type {string} */ text) => sendKey(stripAttachmentPrefix(text).trim());
  const imageSends = pendingImageSends.value.filter((e) => !sendLanded(landed, stripAttachmentPrefix(e.text).trim(), e.after));
  const imageCaptions = new Set(imageSends.map((e) => captionKey(e.text)));
  const queuedCaptions = new Set(queued.filter((q) => stripAttachmentPrefix(q) !== q).map(captionKey));
  const queuedShown = queued.filter((q) => stripAttachmentPrefix(q) === q || !imageCaptions.has(captionKey(q)));
  // CompactingRow stands in for both the /compact sent from here and the bridge's `compacting`. A
  // summary newer than the PreCompact means it already landed.
  const pendingCompact = pendingSends.value.find((p) => isCompactCommand(p.text) && !p.queued && !hasLanded(p.text.trim(), p.after));
  const compactingSince = t && t.compactingSince ? Date.parse(t.compactingSince) : null;
  const lastSummaryAt = Math.max(0, ...displayTurns.filter((x) => x.compactSummary && x.at).map((x) => Date.parse(x.at ?? "")));
  const compactingLive = !!(t && t.compacting && !(compactingSince && lastSummaryAt >= compactingSince)) || !!pendingCompact;
  const compactingFrom = compactingSince || (pendingCompact && pendingCompact.deliveredAt) || null;
  const rawQuestions = t && (t.openQuestions || (t.openQuestion ? [t.openQuestion] : null));
  // Hides the card at once, before the server resolves and the transcript catches up.
  const optimisticHide =
    clarifying.value === selectedId.value ||
    deciding.value === selectedId.value ||
    (decidingQuestion.value && decidingQuestion.value.id === selectedId.value);
  const questions = optimisticHide ? null : rawQuestions;
  const approval = optimisticHide ? null : t && t.approval;
  const dd = decidingDialog.value;
  const dialog =
    optimisticHide || !t || !t.dialog || (dd && dd.id === selectedId.value && dd.sig === dialogSig(t.dialog)) ? null : t.dialog;
  const asked = questions || approval;
  const blocked = asked || dialog;
  const sending =
    pendingSends.value.some((p) => p.fresh && p !== pendingCompact && !hasLanded(bangKey(p.text), p.after)) ||
    pendingImageSends.value.some((p) => p.fresh);
  const ownsLive = liveOwned(
    displayTurns,
    {
      status,
      asked: !!asked,
      dialog: !!dialog,
      compacting: compactingLive,
      sending,
      pendingId: t && t.pendingTool ? t.pendingTool.toolUseId : undefined,
    },
    isPromptTurn,
  );
  // Until its tool_use record is in the thread, a stand-in chip (RunningTool) shows at the bottom.
  const liveInThread =
    !!(t && t.pendingTool) &&
    displayTurns.some((turn) => (turn.content || []).some((b) => b.type === "tool_use" && b.id === t.pendingTool?.toolUseId));
  // An archived session has no pane to send to. A blocked one stays answerable: discovery can mislabel
  // a live blocked session as archived.
  const archived = status === "archived" && !blocked;

  const { rootRef } = useSwipeBack(back);
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null)); // the ONLY scroll region
  const follow = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const hideJump = useRef(/** @type {number | undefined} */ (undefined));
  const lastId = useRef(/** @type {string | null} */ (null));
  const search = searchJump.value?.id === selectedId.value ? searchJump.value : null;
  const retry = useRef(/** @type {((message: import("./failed-sends.js").FailedSend) => void) | null} */ (null));
  const failures = failedSends.value.filter((m) => m.sid === selectedId.value && !m.retrying);
  const reviewing = !!review || failures.length > 0;
  const searchHit = useMemo(() => (t && !t.partial && search && !floor ? resolveSearchHit(turns, search) : null), [t, search, floor]);
  const finished = !compactingLive && !blocked && !sending && status !== "running" && status !== "waiting";

  // Thread window: drawing all 2,400 turns of a long thread froze the main thread for ~300ms. `from`
  // is an absolute turn index, so turns arriving at the bottom never pull turns out from above someone
  // reading history. It is set again on the first bridge-confirmed copy, since the cached copy painted
  // at open can be far behind.
  /** @type {{ id: string | null, from: number, fresh: boolean, grown: boolean }} */
  const winStart = { id: null, from: 0, fresh: false, grown: false };
  const win = useRef(winStart);
  const gap = useRef(/** @type {{ search: SearchJump | null, from: number, to: number } | null} */ (null));
  const filledAbove = useRef(false);
  const [, setWinGrown] = useState(0);
  if (!searchHit || gap.current?.search !== search) gap.current = null;
  if (t && !t.partial) {
    const newest = Math.max(0, keepTurns - THREAD_WINDOW);
    const w = win.current;
    if (w.id !== selectedId.value) win.current = { id: selectedId.value, from: newest, fresh: transcriptFresh.value, grown: false };
    // Removes turns above, so only safe while pinned to the bottom.
    else if (!w.fresh && transcriptFresh.value)
      win.current = { ...w, from: w.grown || !follow.current ? Math.min(w.from, newest) : newest, fresh: true };
    else if (w.from > newest) w.from = newest;
    if (searchHit && searchHit.index < win.current.from) {
      // Draw the match and the live tail, not every exchange between them.
      const from = searchHit.index + THREAD_WINDOW;
      if (from + THREAD_WINDOW < win.current.from) gap.current = { search, from, to: win.current.from };
      win.current.from = searchHit.index;
      win.current.grown = true;
    }
  }
  let start = t && !t.partial && win.current.id === selectedId.value ? win.current.from : 0;
  // Never split an exchange. A long one costs nothing until opened: its work folds to one row.
  const startsAt = (/** @type {number} */ i) => {
    const turn = turns[i];
    return !!turn && startsExchange(turn, isPromptTurn);
  };
  while (start > 0 && !startsAt(start)) start--;
  const skip = gap.current;
  if (skip) {
    skip.to = Math.min(skip.to, keepTurns - THREAD_WINDOW);
    while (skip.from < skip.to && !startsAt(skip.from)) skip.from++;
    while (skip.to > skip.from && !startsAt(skip.to)) skip.to--;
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
  // Growth rewrites scrollTop to keep the reader's place, which would stop a fling or cut short a
  // prev-prompt smooth scroll.
  const lastScrollAt = useRef(0);
  function showEarlier() {
    const quiet = Date.now() - lastScrollAt.current;
    if (quiet < SCROLL_SETTLE_MS) return void setTimeout(showEarlier, SCROLL_SETTLE_MS - quiet);
    const from = Math.max(0, start - THREAD_WINDOW_STEP);
    if (win.current.id !== selectedId.value || from >= win.current.from) return;
    win.current.from = from;
    win.current.grown = true;
    setWinGrown((n) => n + 1);
  }

  const otherAttention = attentionSessions().filter((s) => s.id !== selectedId.value).length;

  // A service hands the turn back, so it isn't a ⏳ wait. With nothing live the pill is a bare entry
  // point to the finished list: an all-time total is noise.
  const bgp = bgParts(t);
  const agents = bgp.agents;
  const runningAgents = agents.filter((a) => a.status === "running").length;
  const workflowsLive = bgp.workflows;
  const waits = bgp.scripts.filter((sc) => !sc.service).length;
  const services = bgp.scripts.length - waits;
  const activeWork = runningAgents + workflowsLive.length + bgp.scripts.length;
  // What the thread's footer reads as "Waiting on background tasks".
  const waitedOn = [
    ...[...workflowsLive, ...bgp.scripts.filter((sc) => !sc.service)].map((sc) => ({
      id: sc.toolUseId,
      at: Date.parse(sc.launchedAt || ""),
    })),
    ...agents.filter((a) => a.status === "running").map((a) => ({ at: Date.parse(a.startedAt || "") })),
  ];
  const workflowsStalled = workflowsLive.filter((wf) => workflowStalled(wf.progress, tick.value)).length;
  const pillLabel =
    activeWork > 0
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

  // A safety poll: a hard-killed agent fires no SubagentStop hook, and a script wake may produce no
  // immediate hook event.
  useEffect(() => {
    if (activeWork === 0) return;
    const iv = setInterval(() => {
      void refreshTranscript();
      if (openSubagent.value) void refreshSubagent();
    }, 15000);
    return () => clearInterval(iv);
  }, [activeWork]);

  // If a turn's last transcript push is lost nothing refetches, and the thread freezes until remount.
  // The status rides the session list's own pushes and GETs, so its change still arrives.
  const prevStatus = useRef(status);
  useEffect(() => {
    if (prevStatus.current === status) return;
    prevStatus.current = status;
    refreshTranscriptSoon();
  }, [status]);

  // A pending send and a queued message advance WITHOUT any hook event: a mid-turn send fires no
  // UserPromptSubmit when queued, and its consumption is a bare transcript append. If the JSONL
  // watcher's pushes don't arrive, only this poll moves the thread on.
  const sendsInFlight = pendingSends.value.length + pendingImageSends.value.length;
  const queuedCount = (t && t.queuedPending && t.queuedPending.length) || 0;
  // A poll re-downloads the whole changed thread, so it runs only while pushes are quiet.
  useEffect(() => {
    if (sendsInFlight === 0 && queuedCount === 0) return;
    const iv = setInterval(() => {
      if (streamLive() && Date.now() - lastTranscriptPushAt < 10_000) return;
      void refreshTranscript();
    }, 2500);
    return () => clearInterval(iv);
  }, [sendsInFlight > 0, queuedCount > 0]);

  const lastTop = useRef(0); // to tell an upward scroll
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
    // Following live output allows slack; a reading or decision target needs an exact position.
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < (reading.current || blocked || searchHit ? 2 : 80);
    // Only scrolling UP stops following. Content that grows between a pin and its scroll event (an
    // image decoding, a card landing) also reads as "off the bottom", and unpinning on that left a
    // session opened from a stale cached copy at the old last message.
    if (atBottom) follow.current = true;
    else if (el.scrollTop < lastTop.current) follow.current = false;
    lastTop.current = el.scrollTop;
    // The buttons sit over the text's right edge, so they show only while the reader scrolls.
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

  // Don't set `follow` here: the post-render effect snaps to the bottom at once while it is true,
  // which fights this smooth scroll and flickers. syncFloat sets it on arrival.
  function jumpToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    showOnScroll.current = false;
    el.scrollTo({ top: el.scrollHeight, behavior: search ? "instant" : "smooth" });
  }

  /** @param {number} dir */
  function jumpPrompt(dir) {
    const el = scrollRef.current;
    if (!el) return;
    const cTop = el.getBoundingClientRect().top;
    const tops = [...el.querySelectorAll(".bubble.user:not(.pending, .sending .bubble)")].map(
      (b) => el.scrollTop + b.getBoundingClientRect().top - cTop,
    );
    if (!tops.length && start === 0) return;
    // A jumped prompt lands `pad + GAP` below the container top, so compare against that line. Against
    // raw scrollTop the focused prompt reads as "below us" and next keeps selecting it.
    const GAP = 12;
    const pad = parseFloat(getComputedStyle(el).paddingTop) || 0;
    const ref = el.scrollTop + pad + GAP;
    let target;
    if (dir < 0) {
      const prev = tops.filter((y) => y < ref - 4);
      // No earlier prompt is drawn: go to the window's top, which grows it.
      target = prev.at(-1) ?? (start > 0 ? pad + GAP : (tops[0] ?? 0));
    } else {
      const next = tops.find((y) => y > ref + 4);
      target = next != null ? next : el.scrollHeight;
    }
    el.scrollTo({ top: Math.max(0, target - pad - GAP), behavior: "smooth" });
  }

  // Sizes the markdown tables (table-layout.js). A probe bubble filled past its max-width reads the
  // cap the CSS gives it. Before paint, so the first frame has its tables in their final form.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => {
      const probe = document.createElement("div");
      probe.className = "turn";
      probe.style.cssText = "height:0;overflow:hidden";
      probe.innerHTML = `<div class="bubble assistant md">${"x ".repeat(400)}</div>`;
      el.appendChild(probe);
      const b = probe.firstElementChild;
      const cs = b && getComputedStyle(b);
      const w = b && cs ? Math.floor(b.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) : 0;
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

  // A tail slice, a cached copy and a confirmed thread can all arrive in turn during one open.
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
      setShowJump(false);
    }
    const prev = prevPaint.current;
    // The saved list painted at a cold open can predate the turn that made the session unread, so the
    // flag is read from confirmed lists until the thread is confirmed too or the reader scrolls. A
    // foreground or a re-tap (`resync`, `open`) unconfirms the open thread: a return to it. It waits
    // for the confirmed thread, since the one on screen is the one you left, and moves only to a newly
    // unread reply.
    if (opened.current.fresh && !threadFresh) opened.current = { ...OPENED, returned: true, shown: opened.current.shown };
    const o = opened.current;
    o.fresh = threadFresh;
    if (!o.settled) {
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
    // The cached thread can be several replies behind: a fresh copy may replace its opening position
    // until the reader moves.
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
      // History was added above the viewport: shift by its height so the turn being read doesn't move.
      el.scrollTop += el.scrollHeight - prev.scrollHeight;
    }
    filledAbove.current = false;
    if (report) o.shown = report.report; // so a return doesn't take it as new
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
    // New content can push us off the bottom without firing a scroll event.
    syncFloat();
  });

  // An illustrated reply's figures take their height once its image sizes arrive (aria-busy clears).
  // Re-render then, so the opening position measures the full report. That render lands before the
  // size observer below would pin the thread to the bottom.
  const [figuresSized, setFiguresSized] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sized = new MutationObserver(() => setFiguresSized((n) => n + 1));
    sized.observe(el, { subtree: true, attributeFilter: ["aria-busy"] });
    return () => sized.disconnect();
  }, []);

  // The thread also changes size without a Detail render: the changes card's fetch landing (its first
  // element is a new child, so no observed box resizes), an image decoding, the dock growing.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Only a height change re-pins: the working row's dots change its width several times a second,
    // which would pull back a reader still inside the 80px follow slack.
    let size = "";
    const pin = () => {
      const now = `${el.scrollHeight} ${el.clientHeight}`;
      if (now === size) return;
      size = now;
      const prev = prevPaint.current;
      // A fold toggle keeps its header in place (anchorFold). One in the subagent overlay isn't in
      // this scroller, so it must not move the thread underneath.
      if (foldAnchor.el && Date.now() < foldAnchor.until && el.contains(foldAnchor.el)) {
        follow.current = false;
        el.scrollTop += foldAnchor.el.getBoundingClientRect().top - foldAnchor.top;
        return;
      }
      if (follow.current) {
        el.scrollTop = el.scrollHeight;
        if (prev) prev.top = el.scrollTop; // the pin's own scroll isn't the reader moving
      } else if (prev?.card && !prev.moved && !prev.matched) {
        // File and PR counts can arrive after a tall decision card was positioned.
        el.scrollTop = topIn(el, prev.card) - topInset(el);
        prev.top = el.scrollTop;
      }
      if (reading.current) reading.current = reportBounds(el);
    };
    // `.turnlist` is `display: contents`, so it has no box and its turns are watched directly.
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
  const mode = t && t.mode;
  // No percent when the session's window is unknown. Mode shows only when it isn't auto: sessions run
  // in auto, so any other mode is worth seeing.
  const tokens = usage ? usage.tokens : null;
  const size = t && t.contextWindow;
  const percent = tokens != null && size ? Math.round((tokens * 100) / size) : null;
  const changes = !archived && html`<${ChangesCard} key=${selectedId.value} /><${PrCard} key=${`pr${selectedId.value}`} />`;
  const beforeLive = blocked && ownsLive;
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
          // upCount: Up-presses to reach the turn in the /rewind picker (0 = not a checkpoint, so no
          // rewind). canCode: a file-editing tool ran after it. Bash edits don't count: Claude doesn't
          // checkpoint them.
          const n = turns.length;
          const editAfter = new Array(n).fill(false);
          let sawEdit = false;
          for (let i = n - 1; i >= 0; i--) {
            editAfter[i] = sawEdit;
            if ((turns[i]?.content || []).some((b) => b.type === "tool_use" && EDIT_TOOLS.has(b.name))) {
              sawEdit = true;
            }
          }
          const upByIndex = upCountByIndex(turns);
          const reverted = new Set(hiddenInterrupts.value.flatMap((h) => (h.sessionId === selectedId.value ? [h.at] : [])));
          /** @type {Set<number>} */
          const hiddenIdx = new Set();
          turns.forEach((t, i) => {
            if (t.at && reverted.has(t.at) && isPromptTurn(t)) hiddenIdx.add(i);
          });
          // A /compact queued behind a running turn is written as bare text before the compaction
          // starts; while it runs, the live row stands for it.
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
          // One list in send order (`sendOrder`): during a compaction a prompt stays an optimistic
          // bubble while a `!cmd` sent after it reaches the server queue, and two lists would show
          // them in the wrong order. Entries sent from elsewhere sort first.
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
                // `deliveredAt`: running. `ackMs`: the bridge confirmed the prompt reached the pane.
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
          // Laid out like the landed turn (Turn).
          (entry, i) => {
            const caption = stripAttachmentPrefix(entry.text).trim();
            const isQueued = queuedCaptions.has(captionKey(entry.text));
            const tag = isQueued ? html`<div class="queuedtag">queued</div>` : html`<${SendingTag} />`;
            return html`<div class=${`turn ${isQueued ? "" : "sending"}`} key=${`pi${i}`}>
              ${entry.urls.map((u) => html`<div class="himg" key=${u}><img src=${u} alt="image" onClick=${() => (lightbox.value = { src: u })} /></div>`)}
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
                key=${`${selectedId.value}:${t?.pendingTool?.toolUseId || questions[0]?.question}`}
                questions=${questions}
                toolUseId=${t?.pendingTool?.toolUseId}
                onResize=${showDecision}
              />`
            : approval
              ? html`<${ApprovalCard} key=${approval.tool_use_id} approval=${approval} onResize=${showDecision} />`
              : dialog && html`<${DialogCard} key=${dialogSig(dialog)} dialog=${dialog} />`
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
        <div class="dock-inner">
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
              class="agentspill${activeWork > 0 ? "" : " archive"}"
              onClick=${() => (showAgents.value = true)}
              aria-label=${`Background work: ${pillLabel}`}
              aria-haspopup="dialog"
              aria-expanded=${showAgents.value}
            >
              ${
                activeWork > 0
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
            blocked
              ? html`<${PendingComposer} kind=${questions ? "question" : approval ? "approval" : "dialog"} />`
              : html`<${Composer} disabled=${archived || missing} status=${status} retry=${retry} />`
          }
        </div>
      </div>
    </div>
  `;
}

const THREAD_WINDOW = 100;
const THREAD_WINDOW_STEP = 200;
const SCROLL_SETTLE_MS = 150;

// Keyed by the window start: a fresh observer per growth step keeps growing while the reader is still
// near the top.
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
