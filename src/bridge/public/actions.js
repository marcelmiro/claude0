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
 * @typedef {{ reason: string, uncertain: boolean }} ActionFailure `uncertain`: it may have landed anyway
 * @typedef {{ id: string, title: string, reason: string, retry: (() => void) | null }} DisposalFailure
 */

/**
 * The bridge's reply, or false once `onFailure` has shown why not. A success shows nothing here.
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

export async function restoreSession() {
  const id = selectedId.value;
  if (!id || restoring.value) return;
  restoring.value = true;
  flash.value = "";
  try {
    // Blocks until Claude's prompt is live (~7-12s).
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
  if (!m || m.upCount === undefined) return;
  // Read before the await. Rewind is offered only at the prompt (idle), so the tail is stable here.
  const sid = selectedId.value;
  if (!sid) return;
  const t = transcript.value;
  const keepTurns = t && t.turns ? keepTurnsForUpCount(t.turns, m.upCount) : -1;
  const rev0 = t ? t.rev : undefined;
  const ok = await action(sid, "rewind", { upCount: m.upCount, text: m.text, mode });
  if (!ok || sid !== selectedId.value) return;
  if (keepTurns >= 0) rewindFloor.value = { keepTurns, rev: rev0 };
  composerPrefill.value = { text: m.text, sessionId: sid };
}

// Archive, snooze and block close the thread before their request resolves, so failures show on
// Home: a flash in the thread would never be seen.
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
  // A one-tap disposal is otherwise invisible, so a mis-tapped preset would go unnoticed.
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

// The /fork request blocks until the fork's prompt is live; Home shows `launching` meanwhile.
export async function forkSession() {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  launching.value = listTitle(s);
  try {
    const data = await action(s.id, "fork", {});
    if (data && data.sessionId) {
      await refreshSessions();
      open(data.sessionId);
    }
  } finally {
    launching.value = "";
  }
}
