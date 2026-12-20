// Session verbs: POSTs to the bridge that flash a failure and refresh on success.
import { signal } from "@preact/signals";
import { formatWakeAbs } from "/wake-abs.js";
import { composerPrefill, flash, launching, menuText, restoring, rewindFloor, selectedId, sessionMenu, transcript } from "./state.js";
import { keepTurnsForUpCount } from "./transcript.js";
import { NO_RESPONSE, slowTimeout } from "./net.js";
import { flashError, notify, reasonText } from "./feedback.js";
import { listTitle } from "./session-format.js";
import { back, cancelReadTimer, open, refreshSessions, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { streamLive } from "./stream.js";

// Send an action and report ok/failure to the caller — the bridge gates
// answer/decision/message server-side and returns {ok,reason}. Failures flash and return
// false; success is silent and returns the response body (the caller updates the UI
// optimistically).
const flashFailure = (failure) => flashError(`✗ ${failure.reason}`);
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
    // The bridge reports no-store before snooze or block can write anything, even though it returns 500.
    const noStore = r.status === 500 && data.ok === false && data.reason === "no-store" && /\/(snooze|block)$/.test(path);
    onFailure({
      reason: r.ok && !data.reason ? NO_RESPONSE : reasonText(data, r.status),
      uncertain: (r.status >= 500 && !noStore) || r.status === 408 || (r.ok && data.ok !== false),
    });
  } catch {
    onFailure({ reason: NO_RESPONSE, uncertain: true });
  }
  return false;
}

// Like action(), but always refreshes on success (no `pushed` gate) and returns null on
// failure — for callers reading extra fields (the /config confirmation `line`).
export async function actionJson(path, body) {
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

export async function rewind(mode) {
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

// These disposals close the thread before their request resolves. Keep failures on
// Home, where a detail-only flash would never be seen. A retry keeps the same target.
export const disposalFailures = signal([]);
export function dismissDisposal(failure) {
  disposalFailures.value = disposalFailures.value.filter((f) => f !== failure);
}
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
export const snoozeSession = (preset) => dispose("snooze", { preset });
export const blockSession = (note) => dispose("block", { note });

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
