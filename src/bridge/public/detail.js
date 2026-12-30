import { useMemo, useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { isCompactCommand, newestTurnAt } from "/sync.js";
import { html } from "./markup.js";
import {
  bubbleWidth,
  clarifying,
  deciding,
  decidingDialog,
  decidingQuestion,
  hiddenInterrupts,
  historySession,
  openSubagent,
  pendingImageSends,
  pendingSends,
  rewindFloor,
  searchJump,
  selectedId,
  openMenu,
  hideRail,
  railHidden,
  showAgents,
  sessions,
  transcript,
  endInView,
  tick,
  transcriptFresh,
  redesign,
  wide,
} from "./state.js";
import { landProps } from "./press.js";
import { dialogSig, EDIT_TOOLS, isPromptTurn, upCountByIndex } from "./transcript.js";
import {
  activityAt,
  attentionSessions,
  dotStyle,
  isAway,
  listTitle,
  nextAttention,
  plural,
  shortMode,
  usageColor,
} from "./session-format.js";
import { back, goOn, listUnconfirmedSince, open, refreshSubagent, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { lastTranscriptPushAt, streamLive } from "./stream.js";
import { SwipeActions } from "./swipe-actions.js";
import { CompactingRow, RunningTool, SendState } from "./turn.js";
import { Thread } from "./report.js";
import { foldAnchor } from "./state.js";
import {
  drift,
  keepPlace,
  matchTop,
  keepOverReload,
  openingBounds,
  placeOf,
  readingMark,
  topIn,
  topInset,
  turnsEnd,
  underBox,
} from "./reading-position.js";
import { resolveSearchHit } from "./search-jump.js";
import { failedSends, reviewFrom } from "./failed-sends.js";
import { answered, liveOwned, startsExchange } from "./exchanges.js";
import { ConnPill, ThreadSkeleton } from "./waiting.js";
import { ApprovalCard, DialogCard, HandoffCard, QuestionCard } from "./cards.js";
import { Composer, PendingComposer } from "./composer.js";
import { answerFor, closingReply } from "./quick-answer.js";
import { FailedSend, SendNotice } from "./send-failures.js";
import { ChangesCard, PrCard } from "./files.js";
import { awayState } from "./rows.js";
import { AgentsPill, backgroundWork, workflowCount } from "./agents.js";
import { PrBlock, PrLink } from "./pr.js";
import { Onward } from "./next-page.js";
import { Outgoing, outgoingSends } from "./outgoing.js";
import { DockBanner } from "./dock-banner.js";
import { readDrafts } from "./drafts.js";
import { traceNet } from "./net.js";

/**
 * @typedef {{ unread: boolean, settled: boolean, fresh: boolean, returned: boolean, moved: boolean, shown: string | null | undefined, place: import("./reading-position.js").Place | null }} Opened
 *   `shown`: the report the open position last went to
 * @typedef {NonNullable<typeof searchJump.value>} SearchJump
 * @typedef {{ partial: boolean, turnsEnd: number, start: number, card: Element | null, sends: number, report: string | undefined,
 *   matched: SearchJump | null, moved: boolean | undefined, top: number }} Paint what the last paint positioned the thread by
 */
/** @type {Opened} */
const OPENED = { unread: false, settled: false, fresh: false, returned: false, moved: false, shown: null, place: null };

const CONTEXT_WARN = 30; // percent
const CONTEXT_CRITICAL = 40;

/** Typing, the reader is past the reply it opened on: the room the keyboard and the message box take must not bring its start back. */
const writing = () => document.documentElement.classList.contains("kb");

const REPLY_LAG_MS = 1000;
/**
 * The list says Claude is done a moment before its reply is in the thread, or before a stopped message is out
 * of it. The live row stays that long, or the thread would shrink and grow again.
 * @param {boolean} owned @param {import("../../types").TranscriptPayload | null} t @param {boolean} can
 */
function useHeldLive(owned, t, can) {
  // Not the array itself: the thread is read again as the turn ends, whether or not anything was added.
  const turns = `${t?.turns.length} ${t?.turns.at(-1)?.at} ${hiddenInterrupts.value.length}`;
  const last = useRef({ turns: "", until: 0 }); // `until`: 0 while Claude works
  const [, again] = useState(0);
  if (!owned && !last.current.until) last.current.until = Date.now() + REPLY_LAG_MS;
  const held = !owned && can && last.current.turns === turns && Date.now() < last.current.until;
  useLayoutEffect(() => {
    if (owned) last.current = { turns, until: 0 };
  });
  useEffect(() => {
    if (!held) return;
    const id = setTimeout(() => again((n) => n + 1), REPLY_LAG_MS);
    return () => clearTimeout(id);
  }, [held]);
  return owned || held;
}

export function Detail() {
  const t = transcript.value;
  const threadFresh = transcriptFresh.value; // read in render, so its change re-renders Detail
  const review = reviewFrom.value?.id === selectedId.value ? reviewFrom.value : null;
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    review?.session ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  const missing = !!review && !session;
  // Claude isn't there yet while a message resumes it: nothing is working, and there is nothing to stop.
  const resuming = [...pendingSends.value, ...pendingImageSends.value].some((p) => p.restoring);
  const status = !session ? "" : resuming ? "archived" : session.status;
  const turns = t ? t.turns : []; // the full branch: Claude's /rewind picker counts over it
  // The turns before the rewound message, until the resend lands. upCount/canCode still use the full
  // branch, since Claude's picker is un-rewound until then, so a second rewind targets correctly.
  const floor = rewindFloor.value;
  const keepTurns = floor ? floor.keepTurns : turns.length;
  const displayTurns = floor ? turns.slice(0, keepTurns) : turns;
  // CompactingRow stands in for both the /compact sent from here and the bridge's `compacting`. A
  // summary newer than the PreCompact means it already landed.
  const outgoing = outgoingSends(t, status, displayTurns);
  const pendingCompact = outgoing.compact;
  const compactingSince = t && t.compactingSince ? Date.parse(t.compactingSince) : null;
  const lastSummaryAt = Math.max(0, ...displayTurns.filter((x) => x.compactSummary && x.at).map((x) => Date.parse(x.at ?? "")));
  const compactingLive = !!(t && t.compacting && !(compactingSince && lastSummaryAt >= compactingSince)) || !!pendingCompact;
  const compactingFrom = compactingSince || (pendingCompact && pendingCompact.deliveredAt) || null;
  const rawQuestions = t && (t.openQuestions || (t.openQuestion ? [t.openQuestion] : null));
  // Hides the card at once, before the server resolves and the transcript catches up.
  const decided = deciding.value?.id === selectedId.value ? deciding.value : null;
  const answeredIt = clarifying.value === selectedId.value || decidingQuestion.value?.id === selectedId.value;
  const optimisticHide = answeredIt || !!decided;
  const questions = answeredIt ? null : rawQuestions;
  const approval = answeredIt || (decided && decided.toolUseId === t?.approval?.tool_use_id) ? null : t && t.approval;
  const dd = decidingDialog.value;
  const dialog =
    optimisticHide || !t || !t.dialog || (dd && dd.id === selectedId.value && dd.sig === dialogSig(t.dialog)) ? null : t.dialog;
  const asked = questions || approval;
  const blocked = asked || dialog;
  const sending = outgoing.texts.some((p) => p.fresh) || pendingImageSends.value.some((p) => p.fresh);
  const owned = liveOwned(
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
  const ownsLive = useHeldLive(owned, t, !sending && !blocked && !compactingLive);
  // Until its tool_use record is in the thread, a stand-in chip (RunningTool) shows at the bottom.
  const liveInThread =
    !!(t && t.pendingTool) &&
    displayTurns.some((turn) => (turn.content || []).some((b) => b.type === "tool_use" && b.id === t.pendingTool?.toolUseId));
  // An archived session has no pane: a message resumes it first. A blocked one stays answerable:
  // discovery can mislabel a live blocked session as archived.
  const archived = status === "archived" && !blocked;
  const away = redesign.value && !!session && !resuming && isAway(session);
  const readOnly = archived && (!redesign.value || session?.restorable === "no");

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
  const closing = useMemo(() => ({ reply: closingReply(turns), at: newestTurnAt(turns) }), [t]);
  const answer = answerFor(closing.reply, Math.max(tick.value, Date.now()) - closing.at); // `tick` redraws it each minute
  const finished = !compactingLive && !blocked && !sending && status !== "running" && status !== "waiting";

  // Thread window: drawing all 2,400 turns of a long thread froze the main thread for ~300ms. `from`
  // is an absolute turn index, so turns arriving at the bottom never pull turns out from above someone
  // reading history. It is set again on the first bridge-confirmed copy, since the cached copy painted
  // at open can be far behind. `size`: how many turns it holds before the reader asks for more. An open
  // draws the last few and has the rest once the page is in place, or a phone misses its first frames.
  /** @type {{ id: string | null, from: number, size: number, fresh: boolean, grown: boolean }} */
  const winStart = { id: null, from: 0, size: THREAD_WINDOW, fresh: false, grown: false };
  const win = useRef(winStart);
  const tailOf = useRef(/** @type {string | null} */ (null)); // the session whose tail was drawn
  const gap = useRef(/** @type {{ search: SearchJump | null, from: number, to: number } | null} */ (null));
  const filledAbove = useRef(false);
  const [, setWinGrown] = useState(0);
  if (!searchHit || gap.current?.search !== search) gap.current = null;
  // A tail is drawn whole, and what is drawn stays.
  if (t?.partial) tailOf.current = selectedId.value;
  if (t && !t.partial) {
    const w = win.current;
    const opens = w.id !== selectedId.value;
    const size = !opens ? w.size : search || tailOf.current === selectedId.value ? THREAD_WINDOW : THREAD_WINDOW_FIRST;
    const newest = Math.max(0, keepTurns - size);
    if (opens) win.current = { id: selectedId.value, from: newest, size, fresh: transcriptFresh.value, grown: false };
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

  const filling = start > 0 && win.current.size < THREAD_WINDOW;
  const fill = () => {
    win.current.size += THREAD_WINDOW_PART;
    setWinGrown((n) => n + 1);
  };
  useEffect(() => {
    if (!filling) return;
    /** @type {number | undefined} */
    let timer;
    const again = () => {
      const quiet = Date.now() - lastScrollAt.current;
      if (quiet < SCROLL_SETTLE_MS) timer = setTimeout(again, SCROLL_SETTLE_MS - quiet);
      else fill();
    };
    timer = setTimeout(again, win.current.size === THREAD_WINDOW_FIRST ? OPENED_MS : FILL_MS);
    return () => clearTimeout(timer);
  }, [filling, win.current.size, selectedId.value]);

  const otherAttention = attentionSessions().filter((s) => s.id !== selectedId.value).length;

  const work = backgroundWork(t);
  const activeWork = work.active;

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
  // What a reader away from the end is looking at. It stays where it is on the screen when something
  // above it changes size: an image arriving, earlier turns, a fold that closes.
  const held = useRef(/** @type {import("./reading-position.js").ReadingMark | null} */ (null));
  /** @param {HTMLElement} el @returns {boolean} false when it is gone */
  function holdPlace(el) {
    const moved = drift(el, held.current);
    if (moved === null || !held.current) return false;
    if (Math.abs(moved) < 1) return true;
    el.scrollTop += moved;
    held.current.at += moved;
    if (prevPaint.current) prevPaint.current.top = el.scrollTop;
    return true;
  }
  /**
   * A scroll reaches the page before its event does, and a draw between the two would take the reader back to
   * the end. Content that shrank moves the thread up too, but then it is at its end.
   * @param {HTMLElement} el
   */
  function noticeScroll(el) {
    const prev = prevPaint.current;
    if (!prev || !follow.current || el.scrollTop > prev.top - 2 || el.scrollHeight - el.clientHeight - el.scrollTop < 2) return;
    follow.current = false;
    prev.moved = true;
    opened.current.moved = true;
    prev.top = el.scrollTop;
    held.current = readingMark(el);
  }
  // The signal changes before the page is drawn again: what is on screen is still the session being left.
  useEffect(() => {
    let was = selectedId.peek();
    return effect(() => {
      const now = selectedId.value;
      if (was && was !== now && scrollRef.current) keepPlace(was, scrollRef.current);
      was = now;
    });
  }, []);
  useEffect(() => {
    const leaving = () => {
      if (selectedId.peek() && scrollRef.current) keepOverReload(selectedId.peek() ?? "", scrollRef.current);
    };
    window.addEventListener("pagehide", leaving);
    return () => window.removeEventListener("pagehide", leaving);
  }, []);
  // PROTOTYPE: a reload that ends away from the end was reported on the Mac and not reproduced. One line in the bridge's
  // journal says how it got there; goes once that is understood.
  useEffect(() => {
    if (performance.now() > 8000) return;
    const from = performance.now();
    /** @type {string[]} */
    const steps = [];
    let last = "";
    let hands = "";
    const touched = (/** @type {Event} */ e) => (hands ||= `${e.type}@${Math.round(performance.now())}`);
    const kinds = ["wheel", "pointerdown", "keydown"];
    for (const k of kinds) document.addEventListener(k, touched, { capture: true, passive: true });
    const look = () => {
      const el = scrollRef.current;
      const now = performance.now();
      const gap = el ? Math.round(el.scrollHeight - el.clientHeight - el.scrollTop) : -1;
      const o = opened.current;
      const at = el
        ? `${Math.round(el.scrollTop)}/${gap}${follow.current ? "f" : ""}${o.unread ? "u" : ""}${o.place ? "p" : ""}${o.moved ? "m" : ""}`
        : "";
      if (at && at !== last) steps.push(`${Math.round(now)}:${(last = at)}`);
      if (now - from < 7000) return void requestAnimationFrame(look);
      for (const k of kinds) document.removeEventListener(k, touched, { capture: true });
      if (gap > 16) traceNet({ kind: "scroll", at: new Date().toISOString(), gap, hands, steps: steps.slice(-14).join(" ") });
    };
    look();
  }, []);
  const reading = useRef(/** @type {ReturnType<typeof openingBounds>} */ (null));
  const showOnScroll = useRef(false);
  // Only a session opened unread starts at its newest reply. Per open, or per return to it.
  const opened = useRef({ ...OPENED });
  const [matchAway, setMatchAway] = useState(false);
  const wasAway = useRef(false); // the resize observer's callback holds an old render's state
  /** @param {number} ms */
  function showButtons(ms) {
    setShowJump(true);
    clearTimeout(hideJump.current);
    hideJump.current = setTimeout(() => {
      hideJump.current = undefined;
      setShowJump(false);
    }, ms);
  }
  /** @param {HTMLElement} el */
  function updateJump(el) {
    const mark = el.querySelector(".search-mark") || el.querySelector(".search-target");
    if (!mark) return setMatchAway((wasAway.current = false));
    const box = el.getBoundingClientRect();
    const pos = mark.getBoundingClientRect();
    const away = pos.bottom < box.top || pos.top > box.bottom - underBox(el);
    if (away && !wasAway.current) showButtons(1800);
    setMatchAway((wasAway.current = away));
  }
  function jumpToMatch() {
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
  // What Claude stopped to ask, while its card is off the screen.
  const askKey = questions
    ? `q:${t?.pendingTool?.toolUseId || questions[0]?.question}`
    : approval
      ? `a:${approval.tool_use_id}`
      : dialog
        ? `d:${dialogSig(dialog)}`
        : "";
  const [askBelow, setAskBelow] = useState(/** @type {{ label: string, title: string } | null} */ (null));
  useLayoutEffect(() => {
    setAskBelow(null);
    const el = scrollRef.current;
    const card = el?.querySelector(".decision");
    if (!askKey || !el || !card) return;
    const text = (/** @type {string} */ selector) => card.querySelector(selector)?.textContent ?? "";
    const io = new IntersectionObserver(
      (es) => setAskBelow(es.at(-1)?.isIntersecting ? null : { label: text(".decision-cue strong"), title: text("h2") }),
      { root: el, rootMargin: "0px 0px -72px 0px" }, // the strip the line itself covers
    );
    io.observe(card);
    return () => io.disconnect();
  }, [askKey, selectedId.value]);
  /** @param {boolean | null} [scrolled] */
  function syncFloat(scrolled = false) {
    const el = scrollRef.current;
    if (!el) return;
    updateJump(el);
    noteEnd(el);
    // Following live output allows slack; a reading or decision target needs an exact position.
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < (reading.current || blocked || searchHit ? 2 : 80);
    // Only scrolling UP stops following. Content that grows between a pin and its scroll event (an
    // image decoding, a card landing) also reads as "off the bottom", and unpinning on that left a
    // session opened from a stale cached copy at the old last message.
    // The slack is for coming back down. A reader who moves up inside it means to leave the end, and a
    // live turn would pull them back at its next line.
    const up = el.scrollTop < lastTop.current;
    if (atBottom && !(up && scrolled && el.scrollHeight - el.scrollTop - el.clientHeight > 2)) follow.current = true;
    else if (up) follow.current = false;
    if (!follow.current) held.current = readingMark(el);
    lastTop.current = el.scrollTop;
    // The buttons sit over the text's right edge, so they show only while the reader scrolls.
    if (!follow.current) {
      if (!scrolled || !showOnScroll.current) return;
      showButtons(1800);
    } else if (showJump && !hideJump.current) showButtons(3000);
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
      opened.current = { ...OPENED, place: placeOf(selectedId.value) };
      showOnScroll.current = false;
      follow.current = true;
      clearTimeout(hideJump.current);
      hideJump.current = undefined;
      setShowJump(false);
    }
    noticeScroll(el);
    const prev = prevPaint.current;
    if (prev) prev.moved ||= writing();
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
      if (!left && session?.unread && !listUnconfirmedSince && (!o.returned || threadFresh)) {
        o.unread = true;
      }
      o.settled = left || (!listUnconfirmedSince && threadFresh);
    } else if (!finished) {
      o.unread = false;
      o.returned = false;
    }
    const report = finished && t && !search && !reviewing ? openingBounds(el, o.unread, o.place) : null;
    reading.current = report;
    const card = el.querySelector(".decision");
    const mark = searchHit && (el.querySelector(".search-mark") || el.querySelector(".search-target"));
    // The cached thread can be several replies behind: a fresh copy may replace its opening position
    // until the reader moves.
    const opening = follow.current || !prev?.moved;
    let placed = false;
    if (mark && prev?.matched !== search) {
      follow.current = false;
      el.scrollTop = matchTop(el, mark);
    } else if (opening && card && card !== prev?.card && !mark) {
      showDecision();
    } else if ((opening || o.returned) && report && (report.report === prev?.report ? !prev?.moved : report.report !== o.shown)) {
      follow.current = false;
      el.scrollTop = report.start;
      placed = true;
    } else if (follow.current || (opening && !o.returned && !mark && !card && !report) || (prev && sendsInFlight > prev.sends)) {
      follow.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (!holdPlace(el) && prev && ((prev.partial && t && !t.partial) || start < prev.start || filledAbove.current)) {
      // What was being read has been redrawn under added history: shift by its height.
      el.scrollTop += turnsEnd(el) - prev.turnsEnd;
    }
    filledAbove.current = false;
    if (report) o.shown = report.report; // so a return doesn't take it as new
    prevPaint.current = {
      partial: !!t?.partial,
      turnsEnd: turnsEnd(el),
      start,
      card,
      sends: sendsInFlight,
      report: report?.report,
      matched: mark ? search : null,
      moved: !placed && prev?.moved,
      top: el.scrollTop,
    };
    // New content can push us off the bottom without firing a scroll event.
    syncFloat();
    // Before the paint: turns above that a screen has room for would move what is on it.
    if (filling && el.scrollTop < FILL_ABOVE) fill();
  });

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
      noticeScroll(el);
      updateJump(el); // the dock growing can cover the match without a scroll
      const prev = prevPaint.current;
      if (prev) prev.moved ||= writing();
      // A fold toggle keeps its header in place (anchorFold). One in the subagent overlay isn't in
      // this scroller, so it must not move the thread underneath.
      if (foldAnchor.el && Date.now() < foldAnchor.until && el.contains(foldAnchor.el)) {
        follow.current = false;
        el.scrollTop += foldAnchor.el.getBoundingClientRect().top - foldAnchor.top;
        if (prev) prev.moved = true;
        return;
      }
      const report = reading.current && openingBounds(el, opened.current.unread, opened.current.place);
      if (report && prev && !prev.moved) {
        // A reply that fit until a card or its figures loaded was at the bottom, so this comes before
        // following: the bottom would now cut off its start.
        follow.current = false;
        el.scrollTop = report.start;
        prev.top = el.scrollTop;
      } else if (follow.current) {
        el.scrollTop = el.scrollHeight;
        if (prev) prev.top = el.scrollTop; // the pin's own scroll isn't the reader moving
      } else if (prev?.card && !prev.moved && !prev.matched) {
        // File and PR counts can arrive after a tall decision card was positioned.
        el.scrollTop = topIn(el, prev.card) - topInset(el);
        prev.top = el.scrollTop;
      } else holdPlace(el);
    };
    // `.turnlist` is `display: contents`, so it has no box and its turns are watched directly.
    const list = el.querySelector(":scope > .turnlist");
    const resized = new ResizeObserver(() => {
      pin();
      noteEnd(el); // after the pin: measured before, a keyboard opening reads as scrolled away
    });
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
  // A copy the bridge hasn't confirmed can end on a question already answered, unless the list says nothing came after it.
  const current = threadFresh || (!listUnconfirmedSince && !!session && Date.parse(activityAt(session)) === closing.at);
  const usualAnswer = finished && !away && current && !floor && !reviewing && !outgoing.texts.length ? answer : "";
  const changes =
    !redesign.value && !archived && html`<${ChangesCard} key=${selectedId.value} /><${PrCard} key=${`pr${selectedId.value}`} />`;
  const beforeLive = blocked && ownsLive;
  // The card says what is wanted; a locked box under it would only say so again. A draft stays in view.
  const bare = redesign.value && !!blocked && !(selectedId.value && readDrafts()[selectedId.value]);
  // The iPhone's bar is a row of the list: the name has the first line, everything else the second.
  const twoLines = redesign.value && !wide.value;
  const first = work.workflows[0];
  const working = [
    first && (first.progress ? `workflow ${workflowCount(first.progress)}` : "workflow"),
    work.running > 0 && plural(work.running, "agent"),
    work.waits > 0 && plural(work.waits, "script"),
  ].filter(Boolean);
  const links = html`<${PrLink} key=${`p${selectedId.value}`}>
            ${
              activeWork > work.services &&
              html`<button class="navitem work" onClick=${() => (showAgents.value = true)}>
              ${
                working[0] // the iPhone has room for one; the page behind it has them all
              }
            </button>`
            }
            <//>`;
  const repo =
    session &&
    html`<span class="navrepo">${session.repo === "~" ? "home" : session.repo}</span>${away && html`<span class="navaway">${awayState(session)}</span>`}`;
  // It says nothing until a third is used; from 40% on, a long session is worth ending or compacting.
  const context =
    percent != null &&
    (redesign.value
      ? percent >= CONTEXT_WARN && html`<span class=${`navctx${percent >= CONTEXT_CRITICAL ? " critical" : ""}`}>${percent}%</span>`
      : html`<span class="navctx" style=${`color:${usageColor(tokens ?? 0)}`}>${percent}%</span>`);
  const sub =
    wide.value &&
    html`<div class="navsub">
      ${repo}
      ${
        activeWork > work.services &&
        html`<button class="navwork" onClick=${() => (showAgents.value = true)}>${working.join(", ")} running</button>`
      }
    </div>`;
  const navbar = html`<div class="navbar">
            ${
              wide.value &&
              railHidden.value &&
              html`<button class="iconbtn railbtn" onClick=${() => hideRail(false)} aria-label="Show the sidebar">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5" /><path d="M9.5 5v14" /></svg>
            </button>`
            }
            <button class="iconbtn backbtn" onClick=${back} aria-label=${search ? "Back to results" : "Back to sessions"}>‹</button>
            <div class="navtitle">
              <div class="navline">
                ${session && html`<span class="dot" style=${dotStyle(session)}></span>`}
                <span class="navname">${session ? listTitle(session) : "session"}</span>
                ${context}
                ${mode && !/auto/i.test(mode) && html`<span class="modebadge">${shortMode(mode)}</span>`}
                <${ConnPill} />
              </div>
              ${twoLines && html`<div class="navsub">${repo}${links}</div>`}
              ${sub}
            </div>
            <!-- Right-aligned cluster, most changeable first: an item only moves when something
                 to its right changes, so ⚡ (driven by other sessions) leads and ⋯ stays put. -->
            ${
              !redesign.value &&
              otherAttention > 0 &&
              html`<button class="attn" onClick=${() => goOn(nextAttention())} aria-label="Next session needing attention">
              ⚡ ${otherAttention} ›
            </button>`
            }
            ${twoLines && html`<${Onward} />`}
            ${wide.value && html`<${PrBlock} key=${selectedId.value} />`}
            ${!redesign.value && html`<${AgentsPill} work=${work} />`}
            ${
              session &&
              html`<button
              class="iconbtn morebtn"
              ...${landProps(() => openMenu(session))}
              aria-label="Session actions"
            >
              ${redesign.value ? html`<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="2" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="14" cy="8" r="1.4" /></svg>` : "⋯"}
            </button>`
            }
            ${twoLines && session && html`<${SwipeActions} s=${session} />`}
          </div>`;
  return html`
    <div class="screen detail" onInput=${() => prevPaint.current && (prevPaint.current.moved = true)}>
      ${redesign.value && navbar}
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
          const waitsAlone =
            !ownsLive &&
            (sending || !answered(displayTurns)) &&
            !!t &&
            status === "running" &&
            !blocked &&
            !t.pendingTool &&
            !compactingLive;
          // Part of the list, so a message takes the place at once that it has when Claude Code records it.
          const going = html`${compactingLive && !blocked && html`<${CompactingRow} since=${compactingFrom} />`}
            <${Outgoing} sends=${outgoing} />
            ${!ownsLive && t && t.pendingTool && !blocked && !liveInThread && html`<${RunningTool} tool=${t.pendingTool} />`}
            ${(waitsAlone || outgoing.unconfirmed) && html`<${SendState} since=${outgoing.opensAt ?? Date.parse(t?.lastPromptAt ?? "")} waiting=${outgoing.unconfirmed} working=${waitsAlone} />`}
        ${failures.map(
          (m) => html`<${FailedSend}
          key=${m.id}
          message=${m}
          retry=${retry}
          disabled=${blocked || readOnly || !session}
          landed=${outgoing.arrived(m)}
        />`,
        )}`;
          const isGoing =
            waitsAlone ||
            (compactingLive && !blocked) ||
            (!ownsLive && !!t?.pendingTool && !blocked && !liveInThread) ||
            outgoing.queued.length + outgoing.texts.length + outgoing.images.length + failures.length > 0;
          /** @param {number} from @param {number} to */
          function thread(from, to) {
            const items = [];
            for (let i = from; i < Math.min(turns.length, to); i++) if (!hiddenIdx.has(i)) items.push({ turn: turns[i], i });
            return html`<${Thread}
                items=${items}
                earlier=${turns.slice(0, from)}
                live=${to === keepTurns && ownsLive}
                beforeLive=${beforeLive && changes}
                searchHit=${searchHit}
                background=${to === keepTurns ? work.waitedOn : null}
                needsYou=${!!blocked}
                upBy=${upByIndex}
                editAfter=${editAfter}
                partial=${!!(t && t.partial)}
                going=${to === keepTurns && isGoing && going}
                goingAt=${outgoing.opensAt ?? failures[0]?.at ?? null}
              />`;
          }
          if (!gap.current || !skip) return thread(start, keepTurns);
          return html`${thread(start, skip.from)}
            <${EarlierTurns} root=${scrollRef} onNear=${fillGap} key=${`${skip.from}:${skip.to}`} gap />
            ${thread(skip.to, keepTurns)}`;
        })()}</div>
        ${!beforeLive && changes}
        ${!archived && session && html`<${HandoffCard} key=${`handoff-${session.id}`} current=${session.inbox?.handoff} sessionId=${session.id} />`}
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
      <div class=${`dock${bare ? " bare" : ""}`}>
        ${
          redesign.value &&
          askBelow &&
          html`<button class="askbelow" onClick=${showDecision}>
          <b>${askBelow.label}</b><span>${askBelow.title}</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
        </button>`
        }
        <div class="dockbtns">
          ${
            search &&
            html`<button class=${`scrollbtn matchbtn${showJump && matchAway ? " show" : ""}`} onClick=${jumpToMatch} aria-label="Back to the match">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg>
          </button>`
          }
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
        <div class="dock-inner">
          <${DockBanner} session=${session} archived=${archived} missing=${missing ? review.notice || "Session unavailable for retry." : null} />
          ${(!wide.value || railHidden.value) && html`<${SendNotice} />` /* else the list beside it has it */}
          ${!redesign.value && navbar}
          ${
            blocked
              ? !bare && html`<${PendingComposer} kind=${questions ? "question" : approval ? "approval" : "dialog"} />`
              : !(redesign.value && readOnly) &&
                html`<${Composer} disabled=${readOnly || missing} status=${status} away=${away} retry=${retry} usualAnswer=${usualAnswer} />`
          }
        </div>
      </div>
    </div>
  `;
}

// `END` is less than the space under a reply's last line: any more and the answer is offered before its question
// shows. It takes more to leave: the question still shows, and the box doesn't change at the first touch.
const END = 16;
const LEFT_END = 64;
/** @param {HTMLElement} el */
function noteEnd(el) {
  const below = el.scrollHeight - el.scrollTop - el.clientHeight;
  const thread = `${selectedId.value} ${newestTurnAt(transcript.value?.turns)}`;
  if (below < END) endInView.value = thread;
  else if (below > LEFT_END || endInView.value !== thread) endInView.value = "";
}

const THREAD_WINDOW = 100;
const THREAD_WINDOW_FIRST = 20;
const THREAD_WINDOW_PART = 10;
const OPENED_MS = 500; // the page has slid in (pages.js)
const FILL_MS = 50; // a pause between the parts, for a finger that came down meanwhile
const FILL_ABOVE = 700; // px: more than `EarlierTurns` looks ahead, or it would ask for 200 more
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
