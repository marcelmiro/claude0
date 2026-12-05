// Session verbs: POSTs to the bridge that flash a failure and refresh on success.
import { formatWakeAbs } from "/wake-abs.js";
import { composerPrefill, flash, launching, menuText, restoring, rewindFloor, selectedId, sessionMenu, transcript } from "./state.js";
import { keepTurnsForUpCount } from "./transcript.js";
import { NO_RESPONSE, slowTimeout } from "./net.js";
import { flashError, notify, reasonText } from "./feedback.js";
import { listTitle } from "./session-format.js";
import { cancelReadTimer, open, refreshSessions, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon } from "./data.js";
import { streamLive } from "./stream.js";

// Send an action and report ok/failure to the caller — the bridge gates
// answer/decision/message server-side and returns {ok,reason}. Failures flash and return
// false; success is silent and returns the response body (the caller updates the UI
// optimistically).
export async function action(path, body, { pushed = false } = {}) {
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

// Multipart sibling of action() for image uploads — identical result handling, but lets
// the browser set the multipart boundary (no JSON content-type header).
export async function actionForm(path, formData, signal = slowTimeout()) {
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

export async function archiveSession() {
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
export async function snoozeSession(preset) {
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

export async function blockSession(note) {
  const s = sessionMenu.value;
  sessionMenu.value = null;
  if (!s) return;
  cancelReadTimer(s.id); // a disposed session never gets a deferred read-clear
  if (selectedId.value === s.id) selectedId.value = null;
  await action(`/sessions/${encodeURIComponent(s.id)}/block`, { note });
}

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
