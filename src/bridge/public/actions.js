// Session verbs: POSTs to the bridge that flash a failure and refresh on success.
import { signal } from "@preact/signals";
import { formatWakeAbs } from "/wake-abs.js";
import { composerPrefill, flash, launching, menuText, restoring, rewindFloor, selectedId, sessionMenu, transcript } from "./state.js";
import { keepTurnsForUpCount } from "./transcript.js";
import { NO_RESPONSE, slowTimeout } from "./net.js";
import { flashError, notify, reasonText } from "./feedback.js";
import { uncertainFailure } from "./failed-sends.js";
import { listTitle } from "./session-format.js";
import { back, cancelReadTimer, open, refreshSessions, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { streamLive } from "./stream.js";

/**
 * @typedef {import("../../types").ActionReply} ActionReply
 * @typedef {import("../../types").BlockRequest} BlockRequest
 * @typedef {import("../../types").ConfigRequest} ConfigRequest
 * @typedef {import("../../types").DecisionRequest} DecisionRequest
 * @typedef {import("../../types").DialogRequest} DialogRequest
 * @typedef {import("../../types").HandoffRequest} HandoffRequest
 * @typedef {import("../../types").MessageRequest} MessageRequest
 * @typedef {import("../../types").RewindRequest} RewindRequest
 * @typedef {import("../../types").SnoozeRequest} SnoozeRequest
 * @typedef {Record<string, never>} EmptyRequest the `{}` a verb with no arguments sends
 * @typedef {{ message: MessageRequest | FormData, decision: DecisionRequest, handoff: HandoffRequest, dialog: DialogRequest, rewind: RewindRequest, snooze: SnoozeRequest, block: BlockRequest, archive: EmptyRequest, unpark: EmptyRequest, unarchive: EmptyRequest }} VerbBodies each session verb's body (a message with attachments goes as form data)
 * @typedef {{ reason: string | number, uncertain: boolean }} ActionFailure why a verb failed (an HTTP status when the bridge gave no reason), and whether it may have landed anyway
 * @typedef {{ id: string, title: string, reason: string | number, retry: (() => void) | null }} DisposalFailure
 */

// Send an action and report ok/failure to the caller — the bridge gates
// answer/decision/message server-side and returns {ok,reason}. Failures flash and return
// false; success is silent and returns the response body (the caller updates the UI
// optimistically).
const flashFailure = (/** @type {ActionFailure} */ failure) => flashError(`✗ ${failure.reason}`);
/**
 * @template {keyof VerbBodies} V
 * @param {`/sessions/${string}/${V}`} path
 * @param {VerbBodies[V]} body
 * @param {{ pushed?: boolean, onFailure?: (failure: ActionFailure) => void, signal?: AbortSignal }} [opts]
 */
export async function action(path, body, { pushed = false, onFailure = flashFailure, signal = slowTimeout() } = {}) {
  try {
    // The browser supplies the multipart boundary for attachments.
    const multipart = body instanceof FormData;
    const r = await fetch(path, {
      method: "POST",
      headers: multipart ? undefined : { "content-type": "application/json" },
      body: multipart ? body : JSON.stringify(body),
      signal,
    });
    /** @type {Partial<ActionReply>} */
    let data = {};
    try {
      data = await r.json();
    } catch {}
    if (r.ok && data.ok === true) {
      // `pushed`: the change lands as a transcript append the live stream pushes.
      if (!(pushed && streamLive())) refreshTranscriptSoon();
      refreshSessionsSoon();
      return data;
    }
    onFailure({
      reason: r.ok && !data.reason ? NO_RESPONSE : reasonText(data, r.status),
      uncertain: uncertainFailure(r, data),
    });
  } catch {
    onFailure({ reason: NO_RESPONSE, uncertain: true });
  }
  return false;
}

// Like action(), but always refreshes on success (no `pushed` gate) and returns null on
// failure — for callers reading extra fields (the /config confirmation `line`).
/**
 * @template {"config" | "fork"} V
 * @param {`/sessions/${string}/${V}`} path
 * @param {{ config: ConfigRequest, fork: EmptyRequest }[V]} body
 */
export async function actionJson(path, body) {
  try {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: slowTimeout(), // /config waits for Claude's own confirmation line
    });
    /** @type {Partial<ActionReply>} */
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

// Resume an archived session from the phone. The request BLOCKS until Claude's prompt is live
// (~7-12s), so show a "Restoring…" state meanwhile; on success the session is now live
// (non-archived) and refreshSessions() flips the dock to the composer. Failures stay archived
// so the button remains for retry — the reason is surfaced via `flash` in the restore row.
export async function restoreSession() {
  const id = selectedId.value;
  if (!id || restoring.value) return;
  restoring.value = true;
  flash.value = "";
  try {
    // Blocks until Claude's prompt is live (~7-12s) — needs the slow tier.
    const r = await fetch(`/sessions/${encodeURIComponent(id)}/restore`, { method: "POST", signal: slowTimeout() });
    /** @type {Partial<ActionReply>} */
    let data;
    try {
      data = await r.json();
    } catch {
      data = {};
    }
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

/** @param {RewindRequest["mode"]} mode */
export async function rewind(mode) {
  const m = menuText.value;
  menuText.value = null;
  if (!m || m.upCount === undefined) return; // the sheet offers Rewind only on a message with an upCount
  // Snapshot BEFORE the await: the target's truncation point + the transcript's current disk
  // revision. Rewind is offered only at the prompt (idle), so the tail is stable here.
  const sid = selectedId.value;
  if (!sid) return;
  const t = transcript.value;
  const keepTurns = t && t.turns ? keepTurnsForUpCount(t.turns, m.upCount) : -1;
  const rev0 = t ? t.rev : undefined;
  const ok = await action(
    `/sessions/${encodeURIComponent(sid)}/rewind`,
    /** @satisfies {RewindRequest} */ ({
      upCount: m.upCount,
      text: m.text,
      mode,
    }),
  );
  if (!ok || sid !== selectedId.value) return; // failed (action flashed) or switched away
  if (keepTurns >= 0) rewindFloor.value = { keepTurns, rev: rev0 };
  composerPrefill.value = { text: m.text, sessionId: sid };
}

// These disposals close the thread before their request resolves. Keep failures on
// Home, where a detail-only flash would never be seen. A retry keeps the same target.
export const disposalFailures = signal(/** @type {DisposalFailure[]} */ ([]));
/** @param {DisposalFailure} failure */
export function dismissDisposal(failure) {
  disposalFailures.value = disposalFailures.value.filter((f) => f !== failure);
}
/**
 * @template {"archive" | "snooze" | "block"} V
 * @param {V} verb
 * @param {VerbBodies[V]} body
 */
async function dispose(verb, body, s = sessionMenu.value) {
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value === s.id) back();
  disposalFailures.value = disposalFailures.value.filter((f) => f.id !== s.id);
  const data = await action(`/sessions/${encodeURIComponent(s.id)}/${verb}`, body, {
    onFailure({ reason, uncertain }) {
      // A lost response can mean the change already landed. Replaying a relative snooze moves its wake time.
      if (uncertain) refreshSessions();
      /** @type {DisposalFailure} */
      const failure = {
        id: s.id,
        title: uncertain ? `Unconfirmed ${verb} · ${listTitle(s)}` : `Couldn’t ${verb} ${listTitle(s)}`,
        reason: uncertain ? `Check the session first · ${reason}` : reason,
        retry: uncertain
          ? null
          : () => {
              if (disposalFailures.value.includes(failure)) dispose(verb, body, s);
            },
      };
      disposalFailures.value = [...disposalFailures.value, failure];
    },
  });
  // Toast the resolved wake — a one-tap disposal is otherwise invisible (the sheet
  // closes and the row files under Parked), so a mis-tapped preset would go unnoticed.
  if (data && data.wakeAt) notify(`Snoozed until ${formatWakeAbs(data.wakeAt, Date.now())}`);
}

export const archiveSession = () => dispose("archive", {});
export const snoozeSession = (/** @type {string} */ preset) => dispose("snooze", /** @satisfies {SnoozeRequest} */ ({ preset }));
export const blockSession = (/** @type {string} */ note) => dispose("block", /** @satisfies {BlockRequest} */ ({ note }));

export async function unparkSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(`/sessions/${encodeURIComponent(s.id)}/unpark`, {});
}

export async function unarchiveSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(`/sessions/${encodeURIComponent(s.id)}/unarchive`, {});
}

// Fork the session: close the sheet, show the same "launching …" hint the new-session flow
// uses (the /fork request BLOCKS until the fork's prompt is live), then open straight into
// the server-determined fork id. The original session is untouched.
export async function forkSession() {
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
