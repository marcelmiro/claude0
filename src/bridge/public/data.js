import { effect } from "@preact/signals";
import { applyTranscriptEvent, overlayResolved, landedSends, sendKey, withAppend, withBangPrefix, withHeldBulk } from "/sync.js";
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
  docWidth,
  error,
  filesView,
  goneOn,
  historySession,
  imageSends,
  inboxStale,
  launchNotice,
  openSubagent,
  pendingImageSends,
  pendingSends,
  takenBack,
  searchJump,
  selectedId,
  sends,
  sentBangs,
  sessions,
  showAgents,
  subTranscript,
  tick,
  transcript,
  transcriptFresh,
  wide,
} from "./state.js";
import { overReload, shownBefore } from "./reload.js";
import { bangKey, dialogSig, sendLanded } from "./transcript.js";
import { reviewFrom, stageFiles, takeFiles, withoutUrls, withUrls } from "./failed-sends.js";
import { readDraftFiles, saveDraftFiles } from "./drafts.js";
import { seenSince, whenUsed } from "./in-use.js";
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
import { bridgeBody, bridgeJson, saveBody, savedBody } from "./bridge-json.js";
import { post, postVerb } from "./request.js";
import { moveLanded, withMove } from "./row-moves.js";
import { activityAt, attentionSessions, homeSection, isAway, upNext, withSections } from "./session-format.js";
import { dropToast } from "./feedback.js";
import { md } from "./markup.js";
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
 */

const CACHED_SESSIONS = 20;
/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 */
export function boundedSet(map, key, value) {
  map.delete(key); // re-insert, so it counts as newest
  map.set(key, value);
  if (map.size > CACHED_SESSIONS) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}
/** @type {Map<string, TranscriptPayload>} */
const transcriptCache = new Map(); // by session id

export let threadUnconfirmedSince = 0; // 0 = confirmed

/**
 * @param {string} id
 * @param {TranscriptPayload} data
 */
function cacheTranscript(id, data) {
  if (data && data.partial) return; // a tail slice must never be a later open's first paint
  heldSince.set(data, Date.now());
  boundedSet(transcriptCache, id, data);
  saveSoon(id, data);
}
/** @type {WeakMap<TranscriptPayload, number>} */
const heldSince = new WeakMap();
/** @type {WeakSet<TranscriptPayload>} */
const preloaded = new WeakSet(); // for the open and resume wait-traces
/** The session on screen, for a resume's wait-trace, and whether what it shows came with a notification. */
export const openThread = () =>
  selectedId.value ? { session: selectedId.value, ...(transcript.value && preloaded.has(transcript.value) && { preloaded: true }) } : {};

/**
 * A thread the worker downloaded as its notification came (`preload`, sw.js). It is newer than a copy held
 * from before it asked, and the open or the resume still brings it current.
 * @param {string} id @param {number} at when it asked @param {string} text
 */
export function takePreloaded(id, at, text) {
  const held = transcriptCache.get(id);
  if (held && (heldSince.get(held) ?? 0) >= at) return;
  /** @type {TranscriptPayload} */
  const data = bridgeBody(text);
  cacheTranscript(id, data);
  preloaded.add(data);
  if (id !== selectedId.value) return;
  transcript.value = data;
  noteWait("resume", { preloaded: true }); // handed over as the page woke
}

// Saved threads (docs/sync.md § Client): iOS evicts the backgrounded app ~12 times a day, emptying
// transcriptCache, so copies are written to the Cache API when the app is hidden, since eviction only
// comes after that. SAVE_DELAY_MS is a backstop, and long because a write stringifies the thread whole,
// which drops frames: one at a time, not within SAVE_QUIET_MS of a touch or a key, since a page may be
// sliding, and never the open one, which may change every few seconds.
// SAVED_TTL_MS counts from the last save.
const SAVED_CACHE = "claude0-transcripts"; // never "claude0-shell-*": sw.js prunes those on update
const SAVED_TTL_MS = 24 * 3600_000;
const SAVED_MAX = 20;
const SAVE_DELAY_MS = 30_000;
const SAVE_NEXT_MS = 1000;
const SAVE_QUIET_MS = 2000;
/** @type {Map<string, TranscriptPayload>} */
const unsaved = new Map(); // by session id
let saveTimer = 0;
const savedKey = (/** @type {string} */ id) => `/saved-thread/${encodeURIComponent(id)}`;
// Goes out with the net trace: without it a quota or a refused store would read exactly like having
// nothing saved.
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
  saveTimer ||= setTimeout(saveOne, SAVE_DELAY_MS);
}

let touchedAt = 0;
for (const ev of ["pointerdown", "touchmove", "wheel", "keydown"])
  document.addEventListener(ev, () => (touchedAt = Date.now()), { capture: true, passive: true });

function saveOne() {
  const quiet = Date.now() - touchedAt;
  if (quiet < SAVE_QUIET_MS) return void (saveTimer = setTimeout(saveOne, SAVE_QUIET_MS - quiet));
  const next = [...unsaved.keys()].find((id) => id !== selectedId.value);
  void flushSaved(next ? [next] : []).then(() => {
    if (unsaved.size) saveTimer ||= setTimeout(saveOne, next ? SAVE_NEXT_MS : SAVE_DELAY_MS);
  });
}

async function flushSaved(ids = [...unsaved.keys()]) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  /** @type {[string, TranscriptPayload][]} */
  const batch = ids.flatMap((id) => {
    const data = unsaved.get(id);
    unsaved.delete(id);
    return data ? [[id, data]] : [];
  });
  if (!batch.length) return;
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
    traceSavedFailure("save", e);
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

// An open's GET waits on this read in the shared subscription chain, so a storage read that never
// settled would stall every later open.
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
      if (saved && r.headers.has("x-preloaded")) preloaded.add(saved);
      return saved;
    } catch (e) {
      traceCatch(e);
      traceSavedFailure("load", e);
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

/** @param {string} id */
async function restoreSaved(id) {
  const data = await loadSaved(id);
  if (!data) return false;
  if (!transcriptCache.has(id)) boundedSet(transcriptCache, id, data);
  if (id === selectedId.value && !transcript.value) {
    transcript.value = data;
    noteWait("open", { saved: true, ...(preloaded.has(data) && { preloaded: true }) });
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

// A verb the server hasn't observed yet overlays the status. Overlays go over every incoming payload,
// so a snapshot computed BEFORE the verb landed can't undo them; they retire on confirmation or expiry
// (`overlayResolved`), never on contradiction. `unblock` (answer/approve) also hides the pending and
// unread flags, which a row draws over its status.
/** @type {Map<string, { status: "running" | "ready", at: number, until: number, unblock?: boolean }>} */
const statusOverlays = new Map(); // by session id
/**
 * Rows an action has moved to another section. As with the statuses, a list from before it can't move one
 * back: it stays until the bridge's list has it there too, or some seconds after the answer. `from`: until
 * then it is drawn where it was, folding up.
 * @typedef {import("./row-moves.js").Move} Move
 * @type {Map<string, { move: Move, was: Move | null, from: number, until: number }>}
 */
const rowMoves = new Map(); // by session id
const MOVE_LANDS_MS = 8000;
/** @type {SessionRow[] | null} */
let rawSessions = null; // the server's last list, before overlays

/** @type {Map<string, { section: string, at: number }>} */
const sectionsSeen = new Map();
function overlaidSessions() {
  const rows = withSections(withStatuses(rawSessions || []), sectionsSeen, Date.now());
  if (rowMoves.size === 0) return rows;
  let out = rows;
  for (const [id, { move, was, from, until }] of rowMoves) {
    const now = Date.now();
    if (now < from) out = was ? withMove(out, id, was) : out;
    else if (
      now > until ||
      (until < Infinity &&
        moveLanded(
          rawSessions?.find((s) => s.id === id),
          move,
        ))
    )
      rowMoves.delete(id);
    else out = withMove(out, id, move);
  }
  return out;
}
const redrawRows = () => void (sessions.value = overlaidSessions());

/**
 * Puts a row where an action will, at once.
 * @param {SessionRow} s @param {Move} move @param {number} [folds] ms it takes to fold up where it was
 * @returns {{ landed: (inbox?: Partial<import("../../types").InboxRowMeta>) => boolean, undo: () => void }} `landed`: the
 *   bridge has done it, with what it knows better; false when the row has been moved again since. `undo`: it has not
 */
export function moveRow(s, move, folds = 0) {
  const mine = { move, was: s.inbox ? { inbox: s.inbox } : null, from: Date.now() + folds, until: Infinity };
  rowMoves.set(s.id, mine);
  redrawRows();
  if (folds) setTimeout(redrawRows, folds + 1);
  return {
    landed(inbox) {
      if (rowMoves.get(s.id) !== mine) return false;
      mine.move = { ...move, inbox: { ...move.inbox, ...inbox } };
      mine.until = Math.max(Date.now(), mine.from) + MOVE_LANDS_MS;
      redrawRows();
      setTimeout(redrawRows, mine.until - Date.now() + 1);
      return true;
    },
    undo() {
      if (rowMoves.get(s.id) !== mine) return;
      rowMoves.delete(s.id);
      redrawRows();
    },
  };
}

/** @param {SessionRow[]} base */
function withStatuses(base) {
  if (statusOverlays.size === 0) return base;
  const now = Date.now();
  return base.map((s) => {
    const o = statusOverlays.get(s.id);
    if (!o) return s;
    if (overlayResolved(o, s.status, now, s.pending)) {
      statusOverlays.delete(s.id);
      return s;
    }
    // A message to a parked or archived session takes it out of there.
    const inbox = o.status === "running" && isAway(s) ? { ...s.inbox, section: /** @type {const} */ ("running"), since: o.at } : s.inbox;
    return { ...s, inbox, status: o.status, ...(o.unblock && { pending: null, unread: false }) };
  });
}

/**
 * @param {string} sid
 * @param {"running" | "ready"} status
 * @param {number} [ms]
 * @param {boolean} [unblock]
 */
export function setStatusOverlay(sid, status, ms = 10000, unblock = false) {
  const overlay = { status, at: Date.now(), until: Date.now() + ms, ...(unblock && { unblock }) };
  statusOverlays.set(sid, overlay);
  sessions.value = overlaidSessions();
  // The true status must come back at expiry even with no new payload.
  setTimeout(() => {
    if (statusOverlays.has(sid)) sessions.value = overlaidSessions();
  }, ms + 100);
  // A slow failure must not roll back a newer send or Stop.
  return () => {
    if (statusOverlays.get(sid) === overlay) clearStatusOverlay(sid);
  };
}

// Answering or deciding proves you saw the block, so it reads the session now. `markRead`'s 2s grace
// guards a completion racing an open, and no turn can complete while the unblocked tool starts. 4s,
// not 10s: a chained next approval keeps `pending` set, and the overlay would hide it in the list until
// expiry.
/** @param {string} sid */
export function setUnblockOverlay(sid) {
  setStatusOverlay(sid, "running", 4000, true);
  void postVerb(sid, "read", {});
}

/** @param {string} sid */
export function clearStatusOverlay(sid) {
  if (statusOverlays.delete(sid)) sessions.value = overlaidSessions();
}

// Concurrent refreshes can resolve out of order: a slow stale response landing last would overwrite a
// fresher list until the next push.
let listReqSeq = 0;
let listAppliedSeq = 0;
// A pushed list computed longer ago than this (the bridge's cache, sent on connect) is shown but stays
// unconfirmed.
const OLD_PUSH_MS = 30_000;
// listUnconfirmedSince: 0 = confirmed. listConfirmedAt is persisted, so "offline · 10m ago" survives a
// relaunch.
export let listUnconfirmedSince = 0;
export let listConfirmedAt = 0;
let listFreshSince = 0; // when it was last confirmed after not being: each push moves listConfirmedAt
try {
  listConfirmedAt = Number(localStorage.getItem("claude0-sessions-at")) || 0;
} catch (err) {
  traceCatch(err);
}

// Pushes stop while the app is hidden.
export function markUnconfirmed() {
  transcriptFresh.value = false;
  listUnconfirmedSince ||= Date.now();
  if (selectedId.value) threadUnconfirmedSince ||= Date.now();
}

// False on a malformed payload.
/** @param {SessionsPayload} data */
function applySessions(data, asOf = Date.now(), fresh = true) {
  const list = data && Array.isArray(data.sessions) ? data.sessions : null;
  if (!list) return false;
  rawSessions = list;
  // overlaidSessions only retires entries it visits, so an overlay whose session left the list would
  // linger.
  for (const id of statusOverlays.keys()) {
    if (!list.some((s) => s.id === id)) statusOverlays.delete(id);
  }
  sessions.value = overlaidSessions();
  endWait("boot");
  if (!selectedId.value) endWait("resume");
  inboxStale.value = !!data.inboxStale;
  followClearedSession();
  // On every payload: a session that turns unread while its detail is showing, or whose row was stale
  // at open(), still gets its ⚡ cleared.
  if (selectedId.value) markRead(selectedId.value);
  authed.value = true;
  if (error.value === NO_RESPONSE) error.value = "";
  if (fresh && (listUnconfirmedSince || !listFreshSince)) listFreshSince = Date.now();
  listUnconfirmedSince = fresh ? 0 : listUnconfirmedSince || Date.now();
  listConfirmedAt = asOf;
  schedulePrefetch();
  listSaveTimer ||= setTimeout(saveList, LIST_SAVE_MS);
  return true;
}

// For the next cold open: iOS evicts the page constantly, but only once it is hidden. Written whole each
// time, so not on every push.
const LIST_SAVE_MS = 5000;
/** @type {number | undefined} */
let listSaveTimer;
function saveList() {
  if (!listSaveTimer) return;
  clearTimeout(listSaveTimer);
  listSaveTimer = undefined;
  try {
    localStorage.setItem("claude0-sessions", saveBody(rawSessions));
    localStorage.setItem("claude0-sessions-at", String(listConfirmedAt));
  } catch (err) {
    traceCatch(err);
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) saveList();
});
window.addEventListener("pagehide", saveList);

// True when a saved list was painted.
export function paintSavedSessions() {
  try {
    /** @type {SessionRow[] | null} */
    const saved = savedBody(localStorage.getItem("claude0-sessions"));
    if (Array.isArray(saved) && saved.length) {
      // Set before the list: effects on it (the prefetch) must see it unconfirmed.
      listUnconfirmedSince = Math.round(performance.timeOrigin);
      rawSessions = saved; // overlays re-derive from it
      sessions.value = saved;
      authed.value = true;
      return true;
    }
  } catch (err) {
    traceCatch(err);
  }
  return false;
}

export async function refreshSessions() {
  const seq = ++listReqSeq;
  try {
    const r = await fetch("/sessions");
    if (r.status === 403) {
      // request-guard.ts: wrong host, or not the tailnet owner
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
    if (seq < listAppliedSeq) return; // a newer response already applied
    if (!applySessions(data)) return;
    listAppliedSeq = seq;
  } catch (err) {
    traceCatch(err);
    error.value = NO_RESPONSE;
  }
}

// False on a malformed payload.
/** @param {SessionsPayload} payload @param {number} computedAt */
export function applySessionsPush(payload, computedAt) {
  // A push is newer than any in-flight GET.
  listAppliedSeq = ++listReqSeq;
  const old = Date.now() - computedAt > OLD_PUSH_MS;
  return applySessions(payload, old ? computedAt : Date.now(), !old);
}

// Everything that can change while the JSONL doesn't: an `unchanged` response replaces these. The
// fields read from the file (turns, usage, lastPromptAt, rev) stay from the held copy.
/** @type {Record<Exclude<keyof TranscriptUnchanged, "unchanged" | "rev" | "bulk">, true>} */
const VOLATILE = {
  approval: true,
  dialog: true,
  pendingTool: true,
  openQuestion: true,
  openQuestions: true,
  subagents: true,
  pendingScripts: true,
  statusline: true,
  mode: true,
  model: true,
  effort: true,
  compacting: true,
  compactingSince: true,
  autoCompactWindow: true,
  contextWindow: true,
};

// Responses can arrive out of order, and a slow one overwriting a fresher one sticks once a turn has
// ended: no further hook event fires, so nothing refetches.
let txReqSeq = 0;
let txAppliedSeq = 0;

/**
 * @param {TranscriptPayload} held
 * @param {TranscriptUnchanged} data
 * @returns {TranscriptPayload}
 */
function withVolatile(held, data) {
  const merged = { ...held };
  // Null when the held copy's agents moved on in flight: they are newer than this answer.
  const whole = withHeldBulk(held, data) ?? { ...data, subagents: held.subagents, bulk: held.bulk };
  swapIn(merged, whole, VOLATILE);
  merged.bulk = { ...held.bulk, ...whole.bulk };
  return merged;
}
/**
 * @template {string} K
 * @param {{ [P in K]?: unknown }} to
 * @param {{ [P in K]?: unknown }} from
 * @param {Record<K, true>} keys
 */
function swapIn(to, from, keys) {
  for (const k in keys) {
    if (k in from) to[k] = from[k];
    else delete to[k]; // omitted = cleared (e.g. question resolved)
  }
}

// With the held rev, an unchanged transcript comes back as the volatile fields only; with the held marks
// a changed one comes as an append.
const heldQuery = (/** @type {TranscriptPayload | null | undefined} */ held) =>
  held?.rev ? `?${new URLSearchParams({ rev: held.rev, marks: held.marks ?? "", bulk: bulkOf(held) })}` : "";
const bulkOf = (/** @type {TranscriptPayload} */ held) => Object.values(held.bulk ?? {}).join("_");

/** @returns {Promise<boolean>} false when nothing answered */
export async function refreshTranscript() {
  const id = selectedId.value;
  if (!id) return true;
  const seq = ++txReqSeq;
  const heldRev = transcript.value && transcript.value.rev;
  const q = heldQuery(transcript.value);
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript${q}`);
    if (!r.ok) return true;
    /** @type {TranscriptResponse} */
    const body = await bridgeJson(r);
    if (id !== selectedId.value) return true; // session switched mid-flight
    // `getBytes` counts what the link carried, so compressed bytes.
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
      if (!held || held.rev !== body.rev) return true; // the held copy moved on; the next refresh offers its rev
      data = withVolatile(held, body);
    } else if ("append" in body) {
      const rebuilt = withAppend(transcript.value, body);
      // The held copy moved on in flight. A push bumps txReqSeq and is newer; an overlapping GET that
      // landed first may be older than this one, so rebuild from what is held now.
      if (!rebuilt) return seq === txReqSeq ? refreshTranscript() : true;
      data = rebuilt;
    } else data = body;
    if (seq < txAppliedSeq) return true; // a newer response already applied
    txAppliedSeq = seq;
    applyTranscript(id, data);
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

// The newest turns first, while the full thread is still on its way. A thread cut to its tail is
// `partial` and carries no `rev`, so it can't satisfy the rev short-circuit or be cached.
const TAIL_TURNS = 40;
/** @param {string} id */
async function fetchTailPaint(id) {
  const seq = ++txReqSeq;
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/transcript?tail=${TAIL_TURNS}`);
    if (!r.ok) return;
    /** @type {TranscriptPayload} */
    const data = await bridgeJson(r);
    if (id !== selectedId.value) return; // session switched mid-flight
    if (seq < txAppliedSeq) return; // a full copy already landed
    txAppliedSeq = seq;
    applyTranscript(id, data);
  } catch (err) {
    traceCatch(err);
  }
}

// Replace, never merge: a rewind can shrink the thread.
/**
 * @param {string} id
 * @param {TranscriptPayload} data
 */
function applyTranscript(id, data) {
  transcript.value = data;
  transcriptFresh.value = true;
  if (id === selectedId.value) {
    threadUnconfirmedSince = 0;
    markRead(id); // the read grace waits for a confirmed thread
    if (data.partial) markWait("open", "paint");
    else {
      for (const w of ["open", "resume"]) {
        markWait(w, "applied");
        noteWait(w, { turns: Array.isArray(data.turns) ? data.turns.length : 0 });
        endWaitAfterPaint(w);
      }
    }
  }
  cacheTranscript(id, data);
  if (deciding.value?.id === id && data.approval?.tool_use_id !== deciding.value.toolUseId) deciding.value = null;
  const dd = decidingDialog.value;
  if (dd && dd.id === id && !(data.dialog && dialogSig(data.dialog) === dd.sig)) decidingDialog.value = null;
  // A different toolUseId is a new question, whose card must show at once.
  const dq = decidingQuestion.value;
  if (dq && dq.id === id) {
    const openId = data.pendingTool && data.pendingTool.toolUseId;
    const sameStillOpen = (data.openQuestions || data.openQuestion) && openId === dq.toolUseId;
    if (!sameStillOpen) decidingQuestion.value = null;
  }
  const back = takenBack.value;
  if (back?.sessionId === id && !data.partial && !transcript.value.turns.some((turn) => turn.at === back.at)) takenBack.value = null;
  if (clarifying.value === id && !(data.openQuestions || data.openQuestion)) clarifying.value = null;
  if (pendingSends.value.length || pendingImageSends.value.length) {
    const landed = landedSends(transcript.value.turns);
    const queued = new Set(withBangPrefix(transcript.value.queuedPending || [], sentBangs).map(sendKey));
    const remaining = pendingSends.value.filter(
      (p) => !queued.has(sendKey(bangKey(p.text))) && !sendLanded(landed, bangKey(p.text), p.after),
    );
    if (remaining.length !== pendingSends.value.length) {
      for (const p of pendingSends.value) if (!remaining.includes(p)) sendWait(p, queued.has(sendKey(bangKey(p.text))) ? "queued" : "ok");
      sends.value = sends.value.filter((p) => p.sid !== id || remaining.includes(p));
    }
    // An image-only send has caption "", and its transcript text is just "[Image #N]", also "" once
    // stripped.
    /** @type {import("./state.js").PendingImageSend[]} */
    const keep = [];
    for (const e of pendingImageSends.value) {
      if (sendLanded(landed, stripAttachmentPrefix(e.text).trim(), e.after)) e.urls.forEach(URL.revokeObjectURL);
      else keep.push(e);
    }
    if (keep.length !== pendingImageSends.value.length) imageSends.value = imageSends.value.filter((e) => e.sid !== id || keep.includes(e));
  }
}

// every push until the re-subscribe lands carries the same stale base
let rebasing = false;
/** @param {TranscriptEvent} msg */
export function applyTranscriptPush(msg) {
  const r = applyTranscriptEvent(transcript.value, msg);
  if ("needsFetch" in r) {
    // The append was built on a copy this device doesn't hold. Fetching re-declares the rev now held,
    // so the bridge's next appends build on it.
    if (rebasing) return;
    rebasing = true;
    subscribeFresh(msg.sessionId);
    openSubChain = openSubChain.finally(() => (rebasing = false));
    return;
  }
  txAppliedSeq = ++txReqSeq; // a push is newer than any in-flight GET
  const push = { push: msg.kind, pushTurns: msg.kind === "append" ? (msg.newTurns || []).length : null };
  noteWait("open", push);
  noteWait("resume", push);
  applyTranscript(msg.sessionId, r.data);
  if (openSubagent.value) void refreshSubagent();
}

export async function refreshSubagent() {
  const o = openSubagent.value;
  const id = selectedId.value;
  if (!o || !id) return;
  try {
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(o.agentId)}`);
    // A toast would sit over the drill-in.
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
    setTimeout(() => openSubagent.value === o && !subTranscript.value && void refreshSubagent(), 2000);
  }
}

const COALESCE_MS = 300;
// An action's own refresh and the SSE broadcast it triggers land within a few hundred ms of each
// other. Callers that must await a fresh result use the raw functions.
/** @param {() => unknown} fn */
function coalesce(fn) {
  let last = 0;
  /** @type {number | null} */
  let timer = null;
  return () => {
    const now = Date.now();
    if (now - last >= COALESCE_MS) {
      last = now;
      fn();
    } else if (!timer) {
      timer = setTimeout(
        () => {
          timer = null;
          last = Date.now();
          fn();
        },
        COALESCE_MS - (now - last),
      );
    }
  };
}
export const refreshSessionsSoon = coalesce(refreshSessions);
export const refreshTranscriptSoon = coalesce(refreshTranscript);

// Through one promise chain: the bridge keeps ONE subscription per device and the last request wins,
// so parallel POSTs from a quick A→B switch could land out of order and leave it pushing A.
/** @type {Promise<unknown>} */
let openSubChain = Promise.resolve();
const postSubscription = (/** @type {string | null} */ sessionId, /** @type {TranscriptPayload | null} */ held = null) =>
  post("/stream/open", {
    sessionId,
    rev: held?.rev ?? null,
    marks: held?.marks,
    bulk: held ? bulkOf(held) : undefined,
  }); // a failure is harmless: the fallback GET keeps the thread alive
function closeSubscription() {
  openSubChain = openSubChain.then(() => postSubscription(null));
}
// The GET carries the bulk because it is compressed and the stream isn't; subscribing with the rev
// then held gets a zero-turn append. `saved`: an open's saved-copy read, which the GET waits for to
// offer that copy's rev.
/**
 * @param {string} id
 * @param {{ saved?: Promise<boolean> | null, wait?: number, asked?: boolean }} [opts] `wait`: how long
 *   to leave it when nothing answers. `asked`: a GET is out already (`resync`), so none is needed once it has answered
 */
export function subscribeFresh(id, { saved = null, wait = RETRY_MS, asked = false } = {}) {
  clearTimeout(retryTimer);
  openSubChain = openSubChain.then(async () => {
    await saved;
    if (selectedId.value !== id) return;
    // One still out may have gone down with the old connection: this one is on the new.
    const answered = (asked && transcriptFresh.value) || (await refreshTranscript());
    if (selectedId.value !== id) return;
    // The stream can outlive the outage, and then nothing else asks for this thread again. A return to
    // the app does (`resync`), so a hidden page stops here.
    if (!answered && threadUnconfirmedSince && !document.hidden) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => selectedId.value === id && subscribeFresh(id, { wait: Math.min(wait * 2, RETRY_MAX_MS) }), wait);
      return;
    }
    await postSubscription(id, transcript.value);
  });
}
const RETRY_MS = 1000;
const RETRY_MAX_MS = 4000;
/** @type {number | undefined} */
let retryTimer;

/** @param {string | null} id */
function switchAttachments(id) {
  if (reviewFrom.value?.id !== id) reviewFrom.value = null;
  stageFiles(selectedId.value, withoutUrls(attachments.value));
  for (const a of attachments.value) URL.revokeObjectURL(a.url);
  attachments.value = id ? takeFiles(id) : [];
}
/** Sessions whose files from before a reload are in the box again: saving earlier would overwrite them with nothing. @type {Set<string>} */
const filesBack = new Set();
/** @param {string} id */
async function bringFilesBack(id) {
  if (filesBack.has(id)) return;
  const saved = await readDraftFiles(id);
  if (filesBack.has(id)) return;
  filesBack.add(id);
  if (selectedId.value !== id) stageFiles(id, saved);
  else if (saved.length) attachments.value = [...withUrls(saved), ...attachments.value];
  else keepFiles();
}
let filesKept = "";
function keepFiles() {
  const id = selectedId.value;
  if (!id || !filesBack.has(id)) return;
  const now = [id, ...attachments.value.map((a) => a.url)].join(" ");
  if (now !== filesKept) saveDraftFiles(id, withoutUrls(attachments.value));
  filesKept = now;
}
if (typeof document !== "undefined")
  effect(() => {
    void attachments.value;
    void selectedId.value;
    queueMicrotask(keepFiles); // an open changes both, one after the other
  });

const SEND_LANDS_MS = 60_000;
/** Those the bridge took long ago have landed, in words this page may not know them by. */
function forgetOldSends() {
  const old = (/** @type {{ ackMs?: number, sentAt: number }} */ p) => p.ackMs != null && Date.now() - p.sentAt > SEND_LANDS_MS;
  for (const e of imageSends.value) if (old(e)) e.urls.forEach(URL.revokeObjectURL);
  imageSends.value = imageSends.value.filter((e) => !old(e));
  sends.value = sends.value.filter((p) => !old(p));
}

// iOS evicts the backgrounded page often, and the update banner's reload is a relaunch too. Stamped on
// open and on every hide, so `at` is when you last looked.
const LAST_OPEN_KEY = "claude0-last-open";
const RESTORE_WINDOW_MS = 10 * 60_000;
function saveLastOpen() {
  try {
    if (selectedId.value) localStorage.setItem(LAST_OPEN_KEY, JSON.stringify({ id: selectedId.value, at: Date.now() }));
    else localStorage.removeItem(LAST_OPEN_KEY);
  } catch (err) {
    traceCatch(err);
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveLastOpen();
});
window.addEventListener("pagehide", saveLastOpen);

overReload("over", () =>
  selectedId.value
    ? {
        sid: selectedId.value,
        files: filesView.value,
        work: showAgents.value,
        diff: diffView.value,
        agent: openSubagent.value,
        hit: searchJump.value,
        old: sessions.value.some((s) => s.id === selectedId.value) ? null : historySession.value,
      }
    : null,
);

export function restoreLastOpen() {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_OPEN_KEY) || "null");
    if (
      !last ||
      typeof last !== "object" ||
      !("id" in last) ||
      typeof last.id !== "string" ||
      !("at" in last) ||
      typeof last.at !== "number"
    )
      return;
    // Beside the list there is always room for a thread, so there the last one reopens however old it is.
    if (selectedId.value || (!wide.value && Date.now() - last.at > RESTORE_WINDOW_MS)) return;
    const over = shownBefore("over");
    const was = over?.sid === last.id ? over : null;
    if (was?.old) historySession.value = was.old;
    if (!was?.old && !sessions.value.some((s) => s.id === last.id)) return;
    open(last.id, { restored: true, jump: was?.hit });
    if (!was) return;
    filesView.value = was.files;
    diffView.value = was.diff;
    showAgents.value = was.work;
    if (was.agent) openAgent(was.agent, was.agent.siblings);
  } catch (err) {
    traceCatch(err);
  }
}

// `tap`: opened from a notification, so the wait's sinceForegroundMs is tap-to-open. `blank`: launched
// from here moments ago, so an empty thread paints instead of the skeleton. It carries no `rev`, so
// the first fetch still loads in full.
/**
 * @param {string} id
 * @param {{ tap?: boolean, restored?: boolean, blank?: boolean, jump?: typeof searchJump.value }} [opts]
 */
export function open(id, { tap = false, restored = false, blank = false, jump = null } = {}) {
  // Viewing a failed send is a detour: keep the search hit for "Back to …".
  const review = reviewFrom.value;
  const reviewingHit = review && review.from === searchJump.value?.id && (id === review.id || id === review.from);
  if (jump || !reviewingHit) searchJump.value = jump;
  if (launchNotice.value?.sessionId === id) launchNotice.value = null;
  // A glance shorter than the read grace doesn't count as read.
  if (selectedId.value && selectedId.value !== id) cancelReadTimer(selectedId.value);
  switchAttachments(id);
  for (const p of pendingSends.value) sendWait(p, "left"); // reads the outgoing transcript
  forgetOldSends();
  selectedId.value = id;
  void bringFilesBack(id);
  saveLastOpen();
  endWait("resume", "left");
  abortPrefetch();
  const row = sessions.value.find((s) => s.id === id);
  const cached = transcriptCache.get(id);
  startWait("open", {
    cached: !!cached,
    ...(row?.unread && { unread: true }),
    ...(cached && prefetchedCopies.has(cached) && { prefetched: true }),
    ...(cached && preloaded.has(cached) && { preloaded: true }),
    ...(tap && { tap }),
    ...(restored && { restored }),
  });
  transcript.value = cached ?? (blank ? { turns: [], approval: null, dialog: null } : null);
  dropToast();
  composerPrefill.value = null;
  closeAgents();
  diffView.value = null;
  filesView.value = false;
  transcriptFresh.value = false;
  threadUnconfirmedSince = Date.now();
  // The tail's `then` is registered on `saved` before subscribeFresh awaits it, so the tail takes its
  // seq first and can't overwrite the full copy.
  const saved = cached ? null : restoreSaved(id);
  void saved?.then((found) => {
    if (!found && id === selectedId.value) void fetchTailPaint(id);
  });
  subscribeFresh(id, { saved });
  markRead(id);
}

// Prefetch: what is likely to be opened next is already here (docs/sync.md § Client). PREFETCH_MAX
// stays under the cache's 20 copies, or each prefetch would evict another prefetched copy and
// re-download it. A session at rest, or waiting on its script, is fetched again at each new turn. One
// in the middle of a turn changes every few seconds under a folded row, so its copy may be a minute
// old: the open catches it up.
const PREFETCH_QUIET_MS = 400;
const PREFETCH_MAX = 14;
const PREFETCH_NEWEST = 5; // of those that need the owner
const RUNNING_STALE_MS = 60_000;
/** @type {Map<string, { lastTurn: string, ok: boolean, at: number }>} */
const prefetched = new Map(); // by session id; ok = its copy was cached
/** @type {WeakSet<TranscriptPayload>} */
const prefetchedCopies = new WeakSet(); // for the open wait-trace
/** @type {{ id: string, ctrl: AbortController } | null} */
let prefetching = null;
let prefetchTimer = 0;

/** @param {SessionRow} s */
function prefetchDue(s) {
  const p = prefetched.get(s.id);
  if (!p || (p.ok && !transcriptCache.has(s.id))) return true;
  return p.lastTurn !== s.lastTurn && (s.status !== "running" || Date.now() - p.at > RUNNING_STALE_MS);
}
/** Likeliest first: the next in turn, the newest that need the owner, what else is new, all that run, then the rest that need them. */
function likelyNext() {
  const since = (/** @type {SessionRow} */ s) => s.inbox?.since ?? 0;
  const of = (/** @type {string} */ section) =>
    sessions.value.filter((s) => homeSection(s) === section).sort((a, b) => since(b) - since(a));
  const yours = of("needs-you");
  const likely = [upNext(), ...yours.slice(0, PREFETCH_NEWEST), ...attentionSessions(), ...of("running"), ...yours];
  return [...new Set(likely)].flatMap((s) => (s && s.id !== selectedId.value ? [s] : [])).slice(0, PREFETCH_MAX);
}

function schedulePrefetch() {
  clearTimeout(prefetchTimer);
  // The open thread comes first.
  if (prefetching || threadUnconfirmedSince || document.hidden || linkDeadSince.value || listUnconfirmedSince || apiInFlight > 0) return;
  const now = Date.now();
  const s = likelyNext().find(prefetchDue);
  if (!s) return;
  const wait = Math.max(apiSettledAt, listFreshSince) + PREFETCH_QUIET_MS - now; // the boot/resume requests follow the list
  if (wait > 0) prefetchTimer = setTimeout(schedulePrefetch, wait);
  else void prefetchTranscript(s);
}

/** @param {SessionRow} s */
async function prefetchTranscript(s) {
  const ctrl = new AbortController();
  prefetching = { id: s.id, ctrl };
  const entry = { lastTurn: s.lastTurn, ok: false, at: Date.now() };
  prefetched.set(s.id, entry);
  const held = transcriptCache.get(s.id) ?? (await loadSaved(s.id));
  const q = heldQuery(held);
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
    renderAhead(data);
  } catch (err) {
    traceCatch(err);
    /* failed: retried once its row changes; aborted: abortPrefetch forgot it */
  } finally {
    clearTimeout(timeout);
    if (prefetching?.ctrl === ctrl) prefetching = null;
    schedulePrefetch();
  }
}

/** How many turns an open draws before the rest. */
export const THREAD_WINDOW_FIRST = 20;
/** Its replies as HTML, which `md` keeps: with nothing rendered yet that is half of what an open takes. @param {TranscriptPayload} data */
function renderAhead(data) {
  for (const turn of data.turns.slice(-THREAD_WINDOW_FIRST)) {
    const last = turn.role === "assistant" ? turn.content?.at(-1) : null;
    if (last?.type === "text") setTimeout(() => md(last.text, docWidth())); // each on its own, between two frames
  }
}

// Forgotten in `prefetched` too, so it is retried once the open is done.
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
  (void sessions.value, selectedId.value, linkDeadSince.value, transcriptFresh.value, tick.value);
  schedulePrefetch();
});
onRequestSettled(schedulePrefetch);

// /clear retires the open session's id and mints a NEW one on the SAME tmux pane, which would strand
// the phone on the archived old id. A real kill leaves the pane empty, so nothing is followed and the
// message box offers to restore.
/** @type {{ id: string, paneId: string } | null} */
let openSessionPane = null; // kept from while it was live
function followClearedSession() {
  const id = selectedId.value;
  if (!id) {
    openSessionPane = null;
    return;
  }
  const cur = sessions.value.find((s) => s.id === id);
  if (cur && cur.paneId && cur.status !== "archived") {
    openSessionPane = { id, paneId: cur.paneId };
    return;
  }
  if (!openSessionPane || openSessionPane.id !== id) return;
  const { paneId } = openSessionPane;
  const succ = sessions.value.find((s) => s.paneId === paneId && s.id !== id && s.status !== "archived");
  if (succ) open(succ.id);
}

/**
 * @param {Pick<import("../../types").SubagentSummary, "agentId" | "description" | "agentType">} agent
 * @param {import("../../types").SubagentSummary[]} siblings
 */
export function openAgent(agent, siblings) {
  openSubagent.value = {
    agentId: agent.agentId,
    description: agent.description,
    agentType: agent.agentType,
    siblings,
  };
  subTranscript.value = null;
  void refreshSubagent();
}

function closeAgents() {
  showAgents.value = false;
  openSubagent.value = null;
  subTranscript.value = null;
}

export function closeSubagent() {
  openSubagent.value = null;
  subTranscript.value = null;
}

// Clears the unread mark after 2s (READ_DWELL_MS in core/viewing.ts matches it), here and on the
// bridge, which clears the Mac's ⚡.
//
// The delay closes a race: the monitor sets ⚡ once, on the running→ready transition, so if Claude
// finishes right as you open, an immediate read would clear that ⚡ before you saw it. It clears only
// if the last turn's time is still the one seen when the timer started: `activityAt`, not `modified`,
// since the transcript mtime moves on bookkeeping writes with no conversation behind them.
//
// A pending timer is never reset, so the steady refresh stream can't starve it. Every applied payload
// calls this again, which also retries a clear the bridge dropped. It waits for `transcriptFresh`: a
// cached or loading thread hasn't shown the unread turn, so an offline open never clears its ⚡. A
// `held` session (a turn end whose ⚡ waits on a script, core/turn-hold.ts) is read the same way, so
// its later release doesn't push.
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
  // The reply can also land after the flag, by a second or two.
  const cameAt = Math.max(Date.parse(activityAt(s)), Date.parse(s.unreadAt ?? "") || 0);
  if (!seenSince(cameAt)) return; // `whenUsed` asks again
  const seen = activityAt(s);
  readTimers.set(
    id,
    setTimeout(() => {
      readTimers.delete(id);
      const cur = sessions.value.find((x) => x.id === id);
      if (!cur || !(cur.unread || cur.held) || selectedId.value !== id || !transcriptFresh.value) return;
      if (activityAt(cur) !== seen) {
        // Restart the grace: the stream may stay quiet after the new turn's own payloads, so waiting
        // for the next one could strand the clear.
        if (selectedId.value === id && document.visibilityState === "visible") markRead(id);
        return;
      }
      // In the raw list too: overlays re-derive from it and would bring the mark back.
      if (rawSessions) rawSessions = rawSessions.map((x) => (x.id === id ? { ...x, unread: false, held: false } : x));
      sessions.value = sessions.value.map((x) => (x.id === id ? { ...x, unread: false, held: false } : x));
      void postVerb(id, "read", {});
    }, 2000),
  );
}

whenUsed(() => selectedId.value && markRead(selectedId.value));

export function back() {
  endWait("open", "left");
  endWait("resume", "left");
  threadUnconfirmedSince = 0;
  if (selectedId.value) cancelReadTimer(selectedId.value);
  closeSubscription();
  for (const p of pendingSends.value) sendWait(p, "left"); // reads the outgoing transcript
  searchJump.value = null;
  switchAttachments(null);
  selectedId.value = null;
  saveLastOpen();
  transcript.value = null;
  historySession.value = null;
  composerPrefill.value = null;
  closeAgents();
  diffView.value = null;
  filesView.value = false;
}

/** The iPhone's way on: the next session slides in over this one. */
export function goOn(next = upNext()) {
  if (!next) return back();
  goneOn.value++;
  open(next.id);
}
/** A session's thread as it would open, before it is. @param {string} id */
export const heldTranscript = (id) => transcriptCache.get(id) ?? null;
