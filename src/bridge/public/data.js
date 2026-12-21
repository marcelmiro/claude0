// The client's copy of server state: the session list with its optimistic status
// overlays, the open session's transcript and subscription, read clears, and switching
// which session is open.
import { effect } from "@preact/signals";
import { applyTranscriptEvent, overlayResolved, landedSends, sendKey, withAppend, withBangPrefix } from "/sync.js";
import { stripAttachmentPrefix } from "/message-text.js";
import {
  attachments,
  authed,
  clarifying,
  composerPrefill,
  deciding,
  decidingDialog,
  decidingQuestion,
  diffView,
  error,
  filesView,
  flash,
  hiddenInterrupts,
  historySession,
  inboxAware,
  inboxStale,
  interruptRestore,
  launchNotice,
  openSubagent,
  pendingImageSends,
  pendingSends,
  rewindFloor,
  searchJump,
  selectedId,
  sentBangs,
  sessions,
  showAgents,
  showHistory,
  subTranscript,
  transcript,
  transcriptFresh,
} from "./state.js";
import { bangKey, dialogSig, isPromptTurn, sendLanded } from "./transcript.js";
import { reviewFrom, stageFiles, takeFiles, withoutUrls } from "./failed-sends.js";
import {
  API_TIMEOUT_MS,
  apiInFlight,
  apiSettledAt,
  endWait,
  endWaitAfterPaint,
  linkDeadSince,
  markWait,
  noteWait,
  NO_RESPONSE,
  onRequestSettled,
  sendWait,
  startWait,
  traceNet,
} from "./net.js";
import { bridgeJson, saveBody, savedBody } from "./bridge-json.js";
import { flashNotice } from "./feedback.js";
import { activityAt, attentionSessions, homeRows } from "./session-format.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").SessionsPayload} SessionsPayload
 * @typedef {import("../../types").TranscriptPayload} TranscriptPayload
 * @typedef {import("../../types").TranscriptUnchanged} TranscriptUnchanged
 * @typedef {import("../../types").TranscriptResponse} TranscriptResponse
 * @typedef {import("../../types").TranscriptEvent} TranscriptEvent
 * @typedef {import("../../types").GuardRefusal} GuardRefusal
 * @typedef {import("../../types").SessionTranscript} SessionTranscript
 * @typedef {import("../../types").StreamOpenRequest} StreamOpenRequest
 */

// Last-fetched payloads per session, so re-opening a session paints instantly
// (stale-while-revalidate — the mount fetch replaces them). Bounded so a long day of
// hopping between sessions doesn't grow memory unchecked.
/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [max]
 */
export function boundedSet(map, key, value, max = 20) {
  map.delete(key); // re-insert → newest position
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}
/** @type {Map<string, TranscriptPayload>} */
const transcriptCache = new Map(); // sessionId → last /transcript payload (open() paints it)

export let threadUnconfirmedSince = 0; // when transcriptFresh last went false (0 = confirmed)

/**
 * @param {string} id
 * @param {TranscriptPayload} data
 */
function cacheTranscript(id, data) {
  if (data && data.partial) return; // a tail slice must never become a later open's instant paint
  boundedSet(transcriptCache, id, data);
  saveSoon(id, data);
}

// Saved threads (docs/sync.md § Client): the cache outlives the page. iOS evicts the
// backgrounded app ~12 times a day, emptying transcriptCache, so copies are also written
// to the Cache API when the app is hidden (eviction only comes after that) and, as a
// backstop, SAVE_DELAY_MS after they change — not sooner: a running thread changes every
// few seconds and each write stringifies it whole. They're read back when an open or a
// prefetch finds no copy in memory, and deleted SAVED_TTL_MS after they were last saved,
// keeping the newest SAVED_MAX.
const SAVED_CACHE = "claude0-transcripts"; // never "claude0-shell-*": sw.js prunes those on update
const SAVED_TTL_MS = 24 * 3600_000;
const SAVED_MAX = 20;
const SAVE_DELAY_MS = 30_000;
/** @type {Map<string, TranscriptPayload>} */
const unsaved = new Map(); // sessionId → newest copy not written yet
let saveTimer = 0;
const savedKey = (/** @type {string} */ id) => `/saved-thread/${encodeURIComponent(id)}`;
// The first storage failure per page life rides the net trace (`kind: "storage"`): without it a
// quota or a refused store would read exactly like having nothing saved.
let savedFailureTraced = false;
/** @param {string} op @param {unknown} error */
function traceSavedFailure(op, error) {
  if (savedFailureTraced) return;
  savedFailureTraced = true;
  traceNet({
    kind: "storage",
    at: new Date().toISOString(),
    op,
    error: (error instanceof Object && "name" in error && error.name) || "Error",
  });
}
const savedStore = () =>
  typeof caches === "undefined"
    ? Promise.resolve(null)
    : caches.open(SAVED_CACHE).catch((e) => {
        traceCatch(e);
        return (traceSavedFailure("open", e), null);
      });

/** @param {string} id @param {TranscriptPayload} data */
function saveSoon(id, data) {
  unsaved.set(id, data);
  saveTimer ||= setTimeout(flushSaved, SAVE_DELAY_MS);
}

async function flushSaved() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!unsaved.size) return;
  const batch = [...unsaved];
  unsaved.clear();
  const store = await savedStore();
  if (!store) return;
  try {
    for (const [id, data] of batch) {
      const headers = { "content-type": "application/json", "x-saved-at": String(Date.now()) };
      await store.put(savedKey(id), new Response(saveBody(data), { headers }));
    }
    await pruneSaved(store);
  } catch (e) {
    traceCatch(e);
    traceSavedFailure("save", e); // the in-memory cache still works
  }
}

/** @param {Cache} store */
async function pruneSaved(store) {
  const kept = [];
  for (const req of await store.keys()) {
    const at = Number((await store.match(req))?.headers.get("x-saved-at")) || 0;
    if (Date.now() - at > SAVED_TTL_MS) await store.delete(req);
    else kept.push({ req, at });
  }
  kept.sort((a, b) => b.at - a.at);
  for (const { req } of kept.slice(SAVED_MAX)) await store.delete(req);
}

// Capped at SAVED_READ_MS: an open's GET waits on this read in the shared subscription chain,
// so a storage read that never settled would stall every later open.
const SAVED_READ_MS = 1000;
/**
 * @param {string} id
 * @returns {Promise<TranscriptPayload | null>}
 */
function loadSaved(id) {
  let timer = 0;
  const read = (async () => {
    try {
      const store = await savedStore();
      const r = store && (await store.match(savedKey(id)));
      if (!r || Date.now() - (Number(r.headers.get("x-saved-at")) || 0) > SAVED_TTL_MS) return null;
      /** @type {TranscriptPayload | null} */
      const saved = savedBody(await r.text());
      return saved;
    } catch (e) {
      traceCatch(e);
      traceSavedFailure("load", e); // falls back to the tail paint
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  const giveUp = new Promise((resolve) => {
    timer = setTimeout(() => {
      traceSavedFailure("load", { name: "TimeoutError" });
      resolve(null);
    }, SAVED_READ_MS);
  });
  return Promise.race([read, giveUp]);
}

// An open that found no copy in memory: paint the saved one, as open() paints a cached copy.
/** @param {string} id */
async function restoreSaved(id) {
  const data = await loadSaved(id);
  if (!data) return false;
  if (!transcriptCache.has(id)) boundedSet(transcriptCache, id, data);
  if (id === selectedId.value && !transcript.value) {
    transcript.value = data;
    noteWait("open", { saved: true });
  }
  return true;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) void flushSaved();
});
setTimeout(
  () =>
    savedStore()
      .then((store) => store && pruneSaved(store))
      .catch((e) => {
        traceCatch(e);
        return traceSavedFailure("prune", e);
      }),
  10_000,
); // after boot's own work

// --- optimistic status overlays (versioned state push) -----------------------
// A verb whose effect the server hasn't observed yet gets a client-side status
// overlay instead of trusting the next payload: send/approve/answer → `running`,
// interrupt → `ready`. Overlays are applied over every incoming sessions payload
// (never by mutating a payload in place), so a snapshot computed BEFORE the verb
// landed can't clobber them backwards; they retire on confirmation or expiry
// (`overlayResolved` in shared/sync.js), never on contradiction. An answer/approve
// overlay (`unblock`) also hides the pending and unread flags: the dot draws `pending`
// over status (`dotStyle`), so masking status alone left it red until the server caught up.
/** @type {Map<string, { status: "running" | "ready", until: number, unblock?: boolean }>} */
const statusOverlays = new Map(); // sid → {status: "running"|"ready", until, unblock?}
/** @type {SessionRow[] | null} */
let rawSessions = null; // the last server-truth list, before overlays

function overlaidSessions() {
  const base = rawSessions || [];
  if (statusOverlays.size === 0) return base;
  const now = Date.now();
  return base.map((s) => {
    const o = statusOverlays.get(s.id);
    if (!o) return s;
    if (overlayResolved(o, s.status, now, s.pending)) {
      statusOverlays.delete(s.id);
      return s;
    }
    return o.unblock ? { ...s, status: o.status, pending: null, unread: false } : { ...s, status: o.status };
  });
}

/**
 * @param {string} sid
 * @param {"running" | "ready"} status
 * @param {number} [ms]
 * @param {boolean} [unblock]
 */
export function setStatusOverlay(sid, status, ms = 10000, unblock = false) {
  const overlay = { status, until: Date.now() + ms, ...(unblock && { unblock }) };
  statusOverlays.set(sid, overlay);
  sessions.value = overlaidSessions();
  // Re-derive at expiry so the true status resurfaces even with no new payload.
  setTimeout(() => {
    if (statusOverlays.has(sid)) sessions.value = overlaidSessions();
  }, ms + 100);
  // A slow failure must not roll back a newer send or Stop.
  return () => {
    if (statusOverlays.get(sid) === overlay) clearStatusOverlay(sid);
  };
}

// Answering a question or deciding an approval resumes the turn and proves you saw the
// block, so it also reads the session now — no 2s grace (`markRead`): that grace guards a
// completion racing an open, and no turn can complete while the unblocked tool starts.
// 4s, not 10s: a chained next approval keeps `pending` set, and the overlay would hide its
// red dot until expiry.
/** @param {string} sid */
export function setUnblockOverlay(sid) {
  setStatusOverlay(sid, "running", 4000, true);
  fetch(`/sessions/${encodeURIComponent(sid)}/read`, { method: "POST" }).catch((err) => {
    traceCatch(err);
  });
}

/** @param {string} sid */
export function clearStatusOverlay(sid) {
  if (statusOverlays.delete(sid)) sessions.value = overlaidSessions();
}

// Order list responses by request sequence, same as the transcript path: concurrent
// refreshes (SSE pushes + fallback GETs) can resolve out of order, and a slow stale
// response landing last would overwrite a fresher list until the next push.
let listReqSeq = 0;
let listAppliedSeq = 0;
// A pushed list the bridge computed longer ago than this (its cache, sent on connect) is
// shown but stays unconfirmed: Home's pill says "syncing" until a fresher one lands.
const OLD_PUSH_MS = 30_000;
// Home's own unconfirmed span (a cold launch painting the saved list, a foreground) and
// when the list was last confirmed — persisted, so "offline · 10m ago" survives a relaunch.
export let listUnconfirmedSince = 0;
export let listConfirmedAt = 0;
try {
  listConfirmedAt = Number(localStorage.getItem("claude0-sessions-at")) || 0;
} catch (err) {
  traceCatch(err);
  /* storage blocked — the offline pill just omits the age */
}

// Pushes stopped while hidden: the list and the open thread are unconfirmed until re-synced.
export function markUnconfirmed() {
  transcriptFresh.value = false;
  listUnconfirmedSince ||= Date.now();
  if (selectedId.value) threadUnconfirmedSince ||= Date.now();
}

// Apply one /sessions payload (from a stream push or a fallback GET) to the app's
// state. Returns false on a malformed payload (never poison the render with it).
/** @param {SessionsPayload} data */
function applySessions(data, asOf = Date.now(), fresh = true) {
  const list = data && Array.isArray(data.sessions) ? data.sessions : null;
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
  inboxStale.value = !!data.inboxStale;
  inboxAware.value = true;
  followClearedSession(); // /clear or /compact on the open session → follow to its successor
  // Re-arm the read clear for the open session on every payload (idempotent while a
  // timer is pending): the one hook both stream pushes and GET fallbacks pass through,
  // so a session that turns unread while its detail is showing — or whose row was
  // stale at open() — still gets its ⚡ consumed.
  if (selectedId.value) markRead(selectedId.value);
  authed.value = true;
  if (error.value === NO_RESPONSE) error.value = ""; // recovered — drop the banner
  listUnconfirmedSince = fresh ? 0 : listUnconfirmedSince || Date.now();
  listConfirmedAt = asOf;
  schedulePrefetch(); // the list is now current: its ⚡ rows can be prefetched
  // Persist for the next cold open (iOS evicts the page constantly): boot hydrates
  // from this so reopening paints the list instantly instead of a spinner.
  try {
    localStorage.setItem("claude0-sessions", saveBody(list));
    localStorage.setItem("claude0-sessions-at", String(asOf));
  } catch (err) {
    traceCatch(err);
    /* private mode / quota — persistence is best-effort */
  }
  return true;
}

// Boot's instant paint: the list applySessions last persisted. True when one was painted.
export function paintSavedSessions() {
  try {
    /** @type {SessionRow[] | null} */
    const saved = savedBody(localStorage.getItem("claude0-sessions"));
    if (Array.isArray(saved) && saved.length) {
      // Before the list: effects on it (the unread prefetch) must see it unconfirmed.
      listUnconfirmedSince = Math.round(performance.timeOrigin); // the saved list, until the first one lands
      rawSessions = saved; // overlays re-derive from the raw list — keep it in step
      sessions.value = saved;
      authed.value = true;
      return true;
    }
  } catch (err) {
    traceCatch(err);
    /* corrupt/absent snapshot — normal spinner boot */
  }
  return false;
}

export async function refreshSessions() {
  const seq = ++listReqSeq;
  try {
    const r = await fetch("/sessions");
    if (r.status === 403) {
      // request-guard.ts refused this page (wrong host, or not the tailnet owner)
      /** @type {Partial<GuardRefusal>} */
      let refusal;
      try {
        refusal = await bridgeJson(r);
      } catch (err) {
        traceCatch(err);
        refusal = {};
      }
      error.value = `bridge refused this page (${refusal.reason ?? "forbidden"})`;
      return void (authed.value = false);
    }
    if (!r.ok) return;
    /** @type {SessionsPayload} */
    const data = await bridgeJson(r);
    if (seq < listAppliedSeq) return; // a newer response already applied — never regress
    if (!applySessions(data)) return;
    listAppliedSeq = seq;
  } catch (err) {
    traceCatch(err);
    error.value = NO_RESPONSE;
  }
}

// A sessions push from the stream. False on a malformed payload.
/** @param {{ payload: SessionsPayload, computedAt?: number }} msg */
export function applySessionsPush(msg) {
  // A push is by definition the newest state — supersede any in-flight GET.
  listAppliedSeq = ++listReqSeq;
  const old = !!msg.computedAt && Date.now() - msg.computedAt > OLD_PUSH_MS;
  return applySessions(msg.payload, old ? msg.computedAt : Date.now(), !old);
}

// Volatile transcript fields — everything that can change while the JSONL doesn't (hook
// events, pane scrape, per-agent files, runner liveness, workflow run dirs). On an
// `unchanged` response these are replaced wholesale from the fresh payload; the
// file-derived bulk (turns, usage, lastPromptAt, rev) is kept from the copy we already hold.
// Keyed by TranscriptUnchanged, so a field it gains or loses fails the typecheck here.
/** @type {Record<Exclude<keyof TranscriptUnchanged, "unchanged" | "rev">, true>} */
const VOLATILE = {
  approval: true,
  dialog: true,
  pendingTool: true,
  openQuestion: true,
  openQuestions: true,
  subagents: true,
  pendingScripts: true,
  statusline: true,
  macDraft: true,
  mode: true,
  model: true,
  effort: true,
  compacting: true,
  compactingSince: true,
  autoCompactWindow: true,
  contextWindow: true,
};

// Responses can arrive out of order: refreshTranscript runs concurrently (SSE bursts,
// polls, post-action refreshes) and a slow full response can land after — and would
// silently overwrite — a fresher one. That overwrite is terminal once a turn ends (no
// further hook event fires for the session, so nothing refetches), so order responses
// by request sequence and never apply one older than the last applied.
let txReqSeq = 0;
let txAppliedSeq = 0;

// The held copy with an `unchanged` response's volatile fields swapped in.
/**
 * @param {TranscriptPayload} held
 * @param {TranscriptUnchanged} data
 * @returns {TranscriptPayload}
 */
function withVolatile(held, data) {
  const merged = { ...held };
  swapIn(merged, data, VOLATILE);
  return merged;
}
/**
 * Each of `keys`' keys copied from `from` onto `to`, or deleted from `to` where `from` lacks it.
 * @template {string} K
 * @param {{ [P in K]?: unknown }} to
 * @param {{ [P in K]?: unknown }} from
 * @param {Record<K, true>} keys
 */
function swapIn(to, from, keys) {
  for (const k in keys) {
    if (k in from) to[k] = from[k];
    else delete to[k]; // omitted volatile field = cleared (e.g. question resolved)
  }
}

// Offer the held revision: an unchanged transcript comes back as the volatile fields only,
// a changed one (`delta`) as an append over the held copy when the bridge still remembers it.
const revQuery = (/** @type {string | null | undefined} */ rev) => (rev ? `?rev=${encodeURIComponent(rev)}&delta=1` : "");

export async function refreshTranscript() {
  const id = selectedId.value;
  if (!id) return;
  const seq = ++txReqSeq;
  const heldRev = transcript.value && transcript.value.rev;
  const q = revQuery(heldRev);
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript${q}`);
    if (!r.ok) return;
    /** @type {TranscriptResponse} */
    const body = await bridgeJson(r);
    if (id !== selectedId.value) return; // session switched mid-flight — drop stale response
    // Whether the held copy was current, and what the link carried (compressed bytes).
    const kind = "unchanged" in body ? "unchanged" : "append" in body ? "delta" : heldRev ? "changed" : "full";
    const get = {
      get: kind,
      getBytes: Number(r.headers.get("content-length")) || null,
      ...("append" in body && { deltaTurns: body.append.newTurns.length }),
    };
    noteWait("open", get);
    noteWait("resume", get);
    let data;
    if ("unchanged" in body) {
      const held = transcript.value;
      if (!held || held.rev !== body.rev) return; // held copy moved on — next poll refetches full
      data = withVolatile(held, body);
    } else if ("append" in body) {
      const rebuilt = withAppend(transcript.value, body);
      // The held copy moved on in flight. A push bumps txReqSeq and is newer; an overlapping
      // GET that landed first may be older than this one, so rebuild from what is held now.
      if (!rebuilt) return void (seq === txReqSeq && refreshTranscript());
      data = rebuilt;
    } else data = body;
    if (seq < txAppliedSeq) return; // a newer response already applied — never regress
    txAppliedSeq = seq;
    applyTranscript(id, data);
  } catch (err) {
    traceCatch(err);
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
/** @param {string} id */
async function fetchTailPaint(id) {
  const seq = ++txReqSeq;
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript?tail=${TAIL_TURNS}`);
    if (!r.ok) return;
    /** @type {TranscriptPayload} */
    const data = await bridgeJson(r);
    if (id !== selectedId.value) return; // session switched mid-flight — drop stale response
    if (seq < txAppliedSeq) return; // a full copy already landed — never regress to a partial
    txAppliedSeq = seq;
    applyTranscript(id, data);
  } catch (err) {
    traceCatch(err);
    /* the racing full fetch covers it */
  }
}

// Apply one complete transcript payload (from a fallback GET or a stream push) and
// reconcile every optimistic transient against it. The payload is always the full
// active conversation branch — replace, never merge (a rewind can shrink it).
/**
 * @param {string} id
 * @param {TranscriptPayload} data
 */
function applyTranscript(id, data) {
  transcript.value = data;
  transcriptFresh.value = true;
  if (id === selectedId.value) {
    threadUnconfirmedSince = 0;
    markRead(id); // the read grace waits for a confirmed thread (markRead)
    if (data.partial)
      markWait("open", "paint"); // the tail slice — the thread has something to read
    else {
      for (const w of ["open", "resume"]) {
        markWait(w, "applied");
        noteWait(w, { turns: Array.isArray(data.turns) ? data.turns.length : 0 });
        endWaitAfterPaint(w);
      }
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
    const reverted = last && isPromptTurn(last) && (last.content || []).some((b) => b.type === "text" && (b.text || "").trim() === txt);
    const present = sendLanded(landedSends(turns), txt, ir.after) || (transcript.value.queuedPending || []).some((q) => q.trim() === txt);
    if (present) ir.seen = true;
    // A Stop tapped right after Send can beat the prompt into the JSONL; "absent" then
    // means not-yet-written, and resolving it as gone skips the hide and the pane clear
    // the bare leaf gets moments later. Absent counts once it was seen, or after the grace.
    const gone = !present && (ir.seen || Date.now() > ir.settleAt);
    if (reverted || gone) {
      if (reverted) {
        hiddenInterrupts.value = [...hiddenInterrupts.value, { sessionId: id, index: turns.length - 1, text: txt, at: last.at }];
        // The revert parked the same text in the Mac pane's input box. Clear it (the
        // text now lives in this composer): a lingering occupied input silently flips
        // every future pre-stream interrupt from revert to keep, and feeds the next
        // send's draft guard a phantom draft. Recoverable at the Mac via C-y.
        fetch(`/sessions/${encodeURIComponent(id)}/clear-input`, { method: "POST" }).catch((err) => {
          traceCatch(err);
        });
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
    const queued = new Set(withBangPrefix(transcript.value.queuedPending || [], sentBangs).map(sendKey));
    const remaining = pendingSends.value.filter(
      (p) => !queued.has(sendKey(bangKey(p.text))) && !sendLanded(landed, bangKey(p.text), p.after),
    );
    if (remaining.length !== pendingSends.value.length) {
      for (const p of pendingSends.value) if (!remaining.includes(p)) sendWait(p, queued.has(sendKey(bangKey(p.text))) ? "queued" : "ok");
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

// A transcript push from the stream for the open session.
// One re-subscribe at a time: every push until it lands carries the same stale base.
let rebasing = false;
/** @param {TranscriptEvent} msg */
export function applyTranscriptPush(msg) {
  const r = applyTranscriptEvent(transcript.value, msg);
  if ("needsFetch" in r) {
    // The append was built on a copy this device doesn't hold: fetch the thread and
    // re-declare the rev now held, so the bridge's next appends build on it.
    if (rebasing) return;
    rebasing = true;
    subscribeFresh(msg.sessionId);
    openSubChain = openSubChain.finally(() => (rebasing = false));
    return;
  }
  txAppliedSeq = ++txReqSeq; // pushes supersede in-flight GETs
  const push = { push: msg.kind, pushTurns: msg.kind === "append" ? (msg.newTurns || []).length : null };
  noteWait("open", push);
  noteWait("resume", push);
  applyTranscript(msg.sessionId, r.data);
  if (openSubagent.value) void refreshSubagent();
}

// Fetch the open subagent's conversation (same {turns} shape as /transcript, rendered
// through the existing Turn). Drops a stale response if the user switched agent/session
// mid-flight; a 404 (file vanished) flashes "transcript unavailable" without crashing.
export async function refreshSubagent() {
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
    /** @type {SessionTranscript} */
    const data = await bridgeJson(r);
    if (openSubagent.value?.agentId !== o.agentId || id !== selectedId.value) return;
    subTranscript.value = data;
  } catch (err) {
    traceCatch(err);
    /* keep last-known */
  }
}

// Coalesce refetch bursts: an action's eager refresh and the SSE broadcast it triggers
// land within a few hundred ms, and each fired a full /sessions + /transcript pair. The
// leading call runs immediately; calls inside the window collapse into one trailing run.
// Sites that must await a guaranteed-fresh result (connect, boot) call the raw functions.
/** @param {() => unknown} fn @param {number} [ms] */
function coalesce(fn, ms = 300) {
  let last = 0;
  /** @type {number | null} */
  let timer = null;
  return () => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn();
    } else if (!timer) {
      timer = setTimeout(
        () => {
          timer = null;
          last = Date.now();
          fn();
        },
        ms - (now - last),
      );
    }
  };
}
export const refreshSessionsSoon = coalesce(refreshSessions);
export const refreshTranscriptSoon = coalesce(refreshTranscript);

// Tell the bridge which session this device has open (null = none). The server
// answers with a forced transcript snapshot over the stream and keeps pushing
// append/snapshot deltas (JSONL watcher + hook events) until unsubscribed.
// Serialized through a promise chain: the server keeps ONE subscription per
// device, last-request-wins, so two parallel POSTs from a rapid A→B switch
// could land out of order and leave the server pushing A while B is on screen.
/** @type {Promise<unknown>} */
let openSubChain = Promise.resolve();
// `handover`: the user opened this thread, so this device takes the session's push
// (handOverSource). Reconnects and rebases re-post without it — they aren't a look.
const postSubscription = (/** @type {string | null} */ sessionId, /** @type {string | null} */ rev = null, handover = false) =>
  fetch("/stream/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(/** @satisfies {StreamOpenRequest} */ ({ sessionId, rev, handover: handover ? true : undefined })),
  }).catch((err) => {
    traceCatch(err);

    /* the fallback GET path still keeps the thread alive */
  });
/** @param {string | null} sessionId */
function openSubscription(sessionId) {
  openSubChain = openSubChain.then(() => postSubscription(sessionId));
}
// Bring the open thread current, then subscribe declaring the rev now held. The GET is
// the bulk path (compressed, with a tiny `unchanged` when the held copy is current), so the
// subscribe answers with a zero-turn append instead of re-shipping the whole thread
// uncompressed. A step superseded by a later open/back is skipped.
// `saved`: an open's saved-copy read — the GET waits for it, to offer that copy's rev.
/**
 * @param {string} id
 * @param {{ handover?: boolean, saved?: Promise<boolean> | null }} [opts]
 */
export function subscribeFresh(id, { handover = false, saved = null } = {}) {
  openSubChain = openSubChain.then(async () => {
    await saved;
    if (selectedId.value !== id) return;
    await refreshTranscript();
    if (selectedId.value !== id) return;
    await postSubscription(id, (transcript.value && transcript.value.rev) || null, handover);
  });
}

// Keep each draft's files with its text, including when View takes us to a failed send.
/** @param {string | null} id */
function switchAttachments(id) {
  if (reviewFrom.value?.id !== id) reviewFrom.value = null;
  stageFiles(selectedId.value, withoutUrls(attachments.value));
  for (const a of attachments.value) URL.revokeObjectURL(a.url);
  for (const e of pendingImageSends.value) e.urls.forEach(URL.revokeObjectURL);
  attachments.value = id ? takeFiles(id) : [];
  pendingImageSends.value = [];
}

// The open session survives a relaunch: iOS evicts the backgrounded page often, and the
// update banner's reload is a relaunch too. Stamped on open and on every hide, so `at` is
// when you last looked; back clears it.
const LAST_OPEN_KEY = "claude0-last-open";
const RESTORE_WINDOW_MS = 10 * 60_000;
function saveLastOpen() {
  try {
    if (selectedId.value) localStorage.setItem(LAST_OPEN_KEY, JSON.stringify({ id: selectedId.value, at: Date.now() }));
    else localStorage.removeItem(LAST_OPEN_KEY);
  } catch (err) {
    traceCatch(err);
    /* storage blocked — a relaunch lands on Home */
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveLastOpen();
});
window.addEventListener("pagehide", saveLastOpen);

// Boot: reopen the session you left within the window, if the list still has it.
export function restoreLastOpen() {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_OPEN_KEY) || "null");
    // `saveLastOpen`'s stamp.
    if (
      !last ||
      typeof last !== "object" ||
      !("id" in last) ||
      typeof last.id !== "string" ||
      !("at" in last) ||
      typeof last.at !== "number"
    )
      return;
    if (selectedId.value || Date.now() - last.at > RESTORE_WINDOW_MS) return;
    if (sessions.value.some((s) => s.id === last.id)) open(last.id, { restored: true });
  } catch (err) {
    traceCatch(err);
    /* unreadable stamp — stay on Home */
  }
}

// `tap`: opened from a notification — the wait's sinceForegroundMs is then tap-to-open.
// `restored`: reopened at boot by restoreLastOpen.
// `blank`: launched from here moments ago — nothing to load, so an empty thread paints
// instead of the skeleton. It carries no `rev`, so the first fetch still loads in full.
/**
 * @param {string} id
 * @param {{ tap?: boolean, restored?: boolean, blank?: boolean, jump?: typeof searchJump.value }} [opts]
 */
export function open(id, { tap = false, restored = false, blank = false, jump = null } = {}) {
  // Viewing a failed send is a detour. Keep the original result for “Back to …”.
  const review = reviewFrom.value;
  const reviewingHit = review && review.from === searchJump.value?.id && (id === review.id || id === review.from);
  if (jump || !reviewingHit) searchJump.value = jump;
  if (launchNotice.value?.sessionId === id) launchNotice.value = null;
  // Leaving a session before its read-grace elapsed: that glance doesn't count as read.
  if (selectedId.value && selectedId.value !== id) cancelReadTimer(selectedId.value);
  switchAttachments(id);
  selectedId.value = id;
  saveLastOpen();
  // Paint the last-fetched copy instantly (stale-while-revalidate) instead of blanking
  // to "loading…"; the refetch below replaces it. First-ever open still shows loading.
  endWait("resume", "left");
  abortPrefetch();
  const row = sessions.value.find((s) => s.id === id);
  const cached = transcriptCache.get(id);
  startWait("open", {
    cached: !!cached,
    ...(row?.unread && { unread: true }),
    ...(cached && prefetchedCopies.has(cached) && { prefetched: true }),
    ...(tap && { tap }),
    ...(restored && { restored }),
  });
  for (const p of pendingSends.value) sendWait(p, "left"); // reads the outgoing transcript
  pendingSends.value = [];
  transcript.value = cached ?? (blank ? { turns: [], approval: null, dialog: null, macDraft: null } : null);
  flash.value = ""; // drop any stale error from the previously-open session
  rewindFloor.value = null; // never carry an optimistic rewind across sessions
  composerPrefill.value = null;
  closeAgents(); // drop any agent list/drill-in from the previously-open session
  diffView.value = null; // drop any diff / changed-files view from the previous session
  filesView.value = false;
  transcriptFresh.value = false;
  threadUnconfirmedSince = Date.now();
  // No copy in memory → try the saved one; with none either, the screen would sit on
  // "loading…" until a full payload crosses the link, so race a tiny tail slice ahead of it
  // for the first paint. The tail's `then` is registered on `saved` before subscribeFresh
  // awaits it, so the tail takes its seq first and can never clobber the full copy.
  const saved = cached ? null : restoreSaved(id);
  void saved?.then((found) => {
    if (!found && id === selectedId.value) void fetchTailPaint(id);
  });
  // A relaunch's restore is no fresh look. A device with notifications revoked keeps its
  // server-side subscription until a push fails, so it must not take the push.
  const canReceive = typeof Notification !== "undefined" && Notification.permission === "granted";
  subscribeFresh(id, { handover: !restored && canReceive, saved });
  markRead(id);
}

// Unread prefetch (docs/sync.md § Client): on Home, each ⚡ session's thread downloads
// into the cache, so opening it paints the current thread instead of an old copy or
// "loading…". The first PREFETCH_MAX of them, one at a time in Home's order, once a fresh
// list has landed and the app's own requests have been quiet PREFETCH_QUIET_MS; opening
// any session aborts it. PREFETCH_MAX stays under the cache's 20 copies, or each prefetch
// would evict another prefetched copy and re-download it. The ⚡ row's `lastTurn` says whether
// the cached copy still matches, so an idle session downloads once per new turn. A running
// one changes every few seconds and the open catches it up anyway: it downloads once, then
// again only after it stops — each download costs the bridge a full transcript compose.
const PREFETCH_QUIET_MS = 400;
const PREFETCH_MAX = 5;
/** @type {Map<string, { lastTurn: string, ok: boolean }>} */
const prefetched = new Map(); // sessionId → { lastTurn, ok }: ok = its copy was cached
/** @type {WeakSet<TranscriptPayload>} */
const prefetchedCopies = new WeakSet(); // cached copies that came from a prefetch, for the open wait-trace
/** @type {{ id: string, ctrl: AbortController } | null} */
let prefetching = null; // { id, ctrl } of the prefetch in flight
let prefetchTimer = 0;

/** @param {SessionRow} s */
function prefetchDue(s) {
  const p = prefetched.get(s.id);
  if (!p || (p.ok && !transcriptCache.has(s.id))) return true; // never fetched, or evicted from the cache
  return p.lastTurn !== s.lastTurn && s.status !== "running";
}

function schedulePrefetch() {
  clearTimeout(prefetchTimer);
  if (prefetching || selectedId.value || document.hidden || linkDeadSince.value || listUnconfirmedSince || apiInFlight > 0) return;
  const now = Date.now();
  const s = homeRows(sessions.value)
    .filter((x) => x.unread)
    .slice(0, PREFETCH_MAX)
    .find(prefetchDue);
  if (!s) return;
  const wait = Math.max(apiSettledAt, listConfirmedAt) + PREFETCH_QUIET_MS - now; // the boot/resume burst follows the list
  if (wait > 0) prefetchTimer = setTimeout(schedulePrefetch, wait);
  else void prefetchTranscript(s);
}

/** @param {SessionRow} s */
async function prefetchTranscript(s) {
  const ctrl = new AbortController();
  prefetching = { id: s.id, ctrl };
  const entry = { lastTurn: s.lastTurn, ok: false };
  prefetched.set(s.id, entry);
  const held = transcriptCache.get(s.id) ?? (await loadSaved(s.id));
  const q = revQuery(held && held.rev);
  const timeout = setTimeout(() => ctrl.abort(new DOMException("prefetch timed out", "TimeoutError")), API_TIMEOUT_MS);
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(s.id)}/transcript${q}`, { signal: ctrl.signal });
    if (!r.ok) return;
    /** @type {TranscriptResponse} */
    const body = await bridgeJson(r);
    if (ctrl.signal.aborted) return;
    let data;
    if ("unchanged" in body) {
      if (!held || held.rev !== body.rev) return;
      data = withVolatile(held, body);
    } else if ("append" in body) {
      data = withAppend(held, body);
      if (!data) return;
    } else data = body;
    cacheTranscript(s.id, data);
    prefetchedCopies.add(data);
    entry.ok = true;
  } catch (err) {
    traceCatch(err);
    /* failed: retried once its row changes; aborted: abortPrefetch forgot it */
  } finally {
    clearTimeout(timeout);
    if (prefetching?.ctrl === ctrl) prefetching = null;
    schedulePrefetch();
  }
}

// An open takes the link: drop the prefetch in flight, to be retried back on Home.
function abortPrefetch() {
  clearTimeout(prefetchTimer);
  if (!prefetching) return;
  prefetched.delete(prefetching.id);
  prefetching.ctrl.abort();
  prefetching = null;
}

effect(() => {
  // Read up front: schedulePrefetch can return before reading them, and an effect only
  // re-runs on the signals its last run read.
  (void sessions.value, selectedId.value, linkDeadSince.value);
  schedulePrefetch();
});
onRequestSettled(schedulePrefetch); // the app's own requests went quiet

// Auto-follow /clear and /compact: both retire the open session's id and mint a NEW one on
// the SAME tmux pane, so the phone would otherwise strand on the now-archived old id (empty,
// restore-only). We track the open session's pane while it's live; when it flips to archived
// (or drops from the active list) and a DIFFERENT live session now holds that pane, that's
// the successor — open it. A real kill leaves the pane empty (no successor), so the restore
// bar still shows. Called after every sessions refresh; stateless beyond the remembered pane.
/** @type {{ id: string, paneId: string } | null} */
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
  const { paneId } = openSessionPane;
  const succ = sessions.value.find((s) => s.paneId === paneId && s.id !== id && s.status !== "archived");
  if (succ) open(succ.id);
}

// Drill into one subagent: stash the row (+ siblings, for the footer prev/next nav),
// close the list sheet, then fetch its conversation.
/**
 * @param {import("../../types").SubagentSummary} agent
 * @param {import("../../types").SubagentSummary[]} siblings
 */
export function openAgent(agent, siblings) {
  openSubagent.value = {
    agentId: agent.agentId,
    description: agent.description,
    agentType: agent.agentType,
    siblings,
  };
  showAgents.value = false;
  subTranscript.value = null;
  void refreshSubagent();
}

// Clear the agent list sheet + any open drill-in (back to the session detail).
function closeAgents() {
  showAgents.value = false;
  openSubagent.value = null;
  subTranscript.value = null;
}

// Back chevron from a drill-in → return to the session detail (the list sheet is already
// dismissed once you've drilled in).
export function closeSubagent() {
  openSubagent.value = null;
  subTranscript.value = null;
  // Back on the detail: hand focus to the pill the drill-in was reached from.
  const pill = document.querySelector(".agentspill");
  if (pill instanceof HTMLElement) pill.focus();
}

// Reading a session clears its unread glow — but only after a 2s grace period (the
// terminal's READ_DWELL_MS in core/viewing.ts matches it), never instantly. The delay closes a race: the monitor sets ⚡ once, on the running→ready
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
// session's detail is open and the page visible. The grace only runs while the open
// thread is a bridge-confirmed copy (`transcriptFresh`; applyTranscript re-arms when
// one lands): a cached or still-loading thread hasn't shown the unread turn, so
// offline, opening a session never consumes its ⚡. A `held` session (a turn end whose
// ⚡ the monitor holds while its script runs, core/turn-hold.ts) is read the same way, so
// its later release doesn't push. Clears locally + on the bridge
// (which writes needsAttention:false to state.json so the Mac's ⚡ clears too); a
// failed POST leaves the bridge's flag set, so the next payload restores the glow.
/** @type {Map<string, number>} */
const readTimers = new Map();
/** @param {string} id */
export function cancelReadTimer(id) {
  const t = readTimers.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    readTimers.delete(id);
  }
}
export function cancelReadTimers() {
  for (const t of readTimers.values()) clearTimeout(t);
  readTimers.clear();
}
/** @param {string} id */
export function markRead(id) {
  const s = sessions.value.find((x) => x.id === id);
  if (!s || !(s.unread || s.held) || readTimers.has(id) || selectedId.value !== id || !transcriptFresh.value) return;
  const seen = activityAt(s);
  readTimers.set(
    id,
    setTimeout(() => {
      readTimers.delete(id);
      const cur = sessions.value.find((x) => x.id === id);
      if (!cur || !(cur.unread || cur.held) || selectedId.value !== id || !transcriptFresh.value) return;
      if (activityAt(cur) !== seen) {
        // A fresh turn arrived mid-grace: keep its ⚡, but restart the grace if the
        // user is still looking at this session — the stream may stay quiet after the
        // turn's own payloads, so waiting for the next one could strand the clear.
        if (selectedId.value === id && document.visibilityState === "visible") markRead(id);
        return;
      }
      // Clear in the raw list too — overlays re-derive from it, and a re-derive from a
      // copy still flagged unread would resurrect the glow until the server's own clear.
      if (rawSessions) rawSessions = rawSessions.map((x) => (x.id === id ? { ...x, unread: false, held: false } : x));
      sessions.value = sessions.value.map((x) => (x.id === id ? { ...x, unread: false, held: false } : x));
      fetch(`/sessions/${encodeURIComponent(id)}/read`, { method: "POST" }).catch((err) => {
        traceCatch(err);
      });
    }, 2000),
  );
}

export function back() {
  endWait("open", "left");
  endWait("resume", "left");
  threadUnconfirmedSince = 0;
  if (selectedId.value) cancelReadTimer(selectedId.value); // backing out within the grace keeps the ⚡
  openSubscription(null); // tear down the transcript push + its server-side watcher
  for (const p of pendingSends.value) sendWait(p, "left"); // reads the outgoing transcript
  pendingSends.value = [];
  // A search keeps its results for Back, even after opening a live row or restoring it.
  // From unfiltered History, only a still-archived thread returns to the list.
  const left = sessions.value.find((s) => s.id === selectedId.value);
  if (!searchJump.value && left && left.status !== "archived") showHistory.value = false;
  searchJump.value = null;
  switchAttachments(null);
  selectedId.value = null;
  saveLastOpen();
  transcript.value = null;
  historySession.value = null; // the stand-in belongs to the closed detail only
  rewindFloor.value = null;
  composerPrefill.value = null;
  closeAgents();
  diffView.value = null; // a diff or changed-files view belongs to the closed session
  filesView.value = false;
}

// Triage forward: jump to the next session needing attention (cycling past the
// current one); if none remain, fall back to the list. This — not linear up/down — is
// how you work a queue of blocked sessions from the phone.
export function gotoNextAttention() {
  const queue = attentionSessions();
  const others = queue.filter((s) => s.id !== selectedId.value);
  if (others.length === 0) return back();
  const cur = queue.findIndex((s) => s.id === selectedId.value);
  const next = cur >= 0 ? queue[(cur + 1) % queue.length] : queue[0];
  if (next) open(next.id);
}
