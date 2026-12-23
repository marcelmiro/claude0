// Session verbs: POSTs to the bridge that flash a failure and refresh on success.
import { signal } from "@preact/signals";
import { formatWakeAbs } from "/wake-abs.js";
import { composerPrefill, flash, launching, menuText, restoring, rewindFloor, selectedId, sessionMenu, transcript } from "./state.js";
import { keepTurnsForUpCount } from "./transcript.js";
import { slowTimeout } from "./net.js";
import { flashError, notify } from "./feedback.js";
import { postVerb } from "./request.js";
import { listTitle } from "./session-format.js";
import { back, cancelReadTimer, open, refreshSessions, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { streamLive } from "./stream.js";

/**
 * @typedef {import("../../types").RewindRequest} RewindRequest
 * @typedef {import("../../types").SessionVerbBodies} SessionVerbBodies
 * @typedef {{ reason: string, uncertain: boolean }} ActionFailure why a verb failed, in words, and whether it may have landed anyway
 * @typedef {{ id: string, title: string, reason: string, retry: (() => void) | null }} DisposalFailure
 */

/**
 * POST a session verb, then refresh the thread and the list. Gives back the bridge's reply, or
 * false once `onFailure` has shown why not (a flash by default): a success shows nothing here,
 * the caller updates the UI optimistically.
 * @template {keyof SessionVerbBodies} V
 * @param {string} id
 * @param {V} verb
 * @param {import("./request.js").VerbBody<V>} body
 * @param {{ pushed?: boolean, onFailure?: (failure: ActionFailure) => void, signal?: AbortSignal }} [opts]
 */
export async function action(
  id,
  verb,
  body,
  { pushed = false, onFailure = ({ reason }) => flashError(`✗ ${reason}`), signal = slowTimeout() } = {},
) {
  const reply = await postVerb(id, verb, body, { signal });
  if (!reply.ok) {
    onFailure(reply);
    return false;
  }
  // `pushed`: the change lands as a transcript append the live stream pushes.
  if (!(pushed && streamLive())) refreshTranscriptSoon();
  refreshSessionsSoon();
  return reply;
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
    const reply = await postVerb(id, "restore", {}, { signal: slowTimeout() });
    if (reply.ok) {
      await refreshSessions();
      if (id === selectedId.value) await refreshTranscript();
    } else {
      flash.value = `restore failed: ${reply.reason}`;
    }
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
  const ok = await action(sid, "rewind", { upCount: m.upCount, text: m.text, mode });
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
 * @param {SessionVerbBodies[V]} body
 */
async function dispose(verb, body, s = sessionMenu.value) {
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value === s.id) back();
  disposalFailures.value = disposalFailures.value.filter((f) => f.id !== s.id);
  const data = await action(s.id, verb, body, {
    onFailure({ reason, uncertain }) {
      // A lost response can mean the change already landed. Replaying a relative snooze moves its wake time.
      if (uncertain) void refreshSessions();
      /** @type {DisposalFailure} */
      const failure = {
        id: s.id,
        title: uncertain ? `Unconfirmed ${verb} · ${listTitle(s)}` : `Couldn’t ${verb} ${listTitle(s)}`,
        reason: uncertain ? `Check the session first · ${reason}` : reason,
        retry: uncertain
          ? null
          : () => {
              if (disposalFailures.value.includes(failure)) void dispose(verb, body, s);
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
export const snoozeSession = (/** @type {import("../../types").WakePreset} */ preset) => dispose("snooze", { preset });
export const blockSession = (/** @type {string} */ note) => dispose("block", { note });

export async function unparkSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(s.id, "unpark", {});
}

export async function unarchiveSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  await action(s.id, "unarchive", {});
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
    const data = await action(s.id, "fork", {}); // the reply carries the new fork's id
    if (data && data.sessionId) {
      await refreshSessions();
      open(data.sessionId);
    }
  } finally {
    launching.value = "";
  }
}
