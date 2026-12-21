// The composer: input, drafts, attachments, sends, and the composer button.
import { useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { newestTurnAt } from "/sync.js";
import { safeUploadName, withSkill } from "/message-text.js";
import { html } from "./markup.js";
import {
  attachments,
  composerPrefill,
  configSheet,
  dictationAvailable,
  historySession,
  interruptRestore,
  lightbox,
  pendingImageSends,
  pendingSends,
  selectedId,
  sendOrder,
  sentBangs,
  sessions,
  skillPins,
  transcript,
} from "./state.js";
import { bangKey, isSlashCommand } from "./transcript.js";
import { FILE_SEND_TIMEOUT_MS, MAX_FILE_BYTES, NO_RESPONSE, slowTimeout } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { FailureNotice, flashError, flashNotice, reasonText, warningIcon } from "./feedback.js";
import { clearStatusOverlay, open, refreshSessions, refreshTranscript, setStatusOverlay } from "./data.js";
import { action, disposalFailures, dismissDisposal } from "./actions.js";
import { archivedSession, listTitle } from "./session-format.js";
import {
  beginSend,
  failedSends,
  forgetFailed,
  keepFailed,
  reviewFrom,
  sendInFlight,
  stageFiles,
  withUrls,
  withoutUrls,
} from "./failed-sends.js";
import {
  DICTATION_ATTEMPTS,
  DICTATION_OFFLINE_MS,
  dtrace,
  ensureMic,
  holdScreenAwake,
  liveComposer,
  markTakeStart,
  meter,
  mic,
  micLevel,
  micState,
  startMeter,
  startRecorder,
  unlockMeter,
  wordChanges,
} from "./dictation.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").ActionReply} ActionReply
 * @typedef {import("../../types").DictationCleanup} DictationCleanup
 * @typedef {import("../../types").DictationForgetRequest} DictationForgetRequest
 * @typedef {import("../../types").DictationOutcome} DictationOutcome
 * @typedef {import("../../types").DictationOutcomeRequest} DictationOutcomeRequest
 * @typedef {import("../../types").HistoryPayload} HistoryPayload
 * @typedef {import("../../types").MessageRequest} MessageRequest
 * @typedef {import("../../types").Refusal} Refusal
 * @typedef {import("../../types").SlashCommand} SlashCommand
 * @typedef {import("./failed-sends.js").FailedSend} FailedMessage
 * @typedef {import("./failed-sends.js").SendableMessage} SendableMessage
 * @typedef {import("../../types").DictatedText} Dictated
 * @typedef {import("preact").RefObject<((message: FailedMessage) => void) | null>} RetryRef the open composer's retry, for a failed send's Retry here
 */

// Restore-on-interrupt: interrupting right after a send makes Claude Code hand the prompt
// back to its own input box — the turn drops off the active branch, so the phone's thread
// loses the message and the composer is empty, with the text stranded in the Mac pane.
// After a Stop fires we watch the refetched transcript: if the last-sent text is no longer
// a user turn (and not queued), it returns to the composer, mirroring the TUI. If it's
// still in the thread (a mid-turn interrupt), the intent expires silently.
/** @type {Map<string, { text: string, after: number, queued: boolean }>} */
const lastSentText = new Map(); // sid → {text, after, queued}; read only inside event handlers, not reactive

// Downscale a picked image in-browser to ≤1568px long edge (Claude's max useful
// resolution) and JPEG-compress it — a 10MB phone photo becomes a few hundred KB. Falls
// back to the original File if the browser can't decode it. `imageOrientation:"from-image"`
// honours EXIF rotation so portrait photos don't arrive sideways.
/** @param {File} file */
async function downscale(file, maxEdge = 1568, quality = 0.85) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file; // no 2D canvas: the original goes up, as when decoding fails
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    /** @type {Blob | null} */
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", quality));
    return blob || file;
  } catch (err) {
    traceCatch(err);
    return file;
  }
}

// An undecodable image (e.g. an SVG) goes up as a file. The bridge accepts only
// the image types it knows.
/**
 * @param {File} file
 * @returns {Promise<import("./failed-sends.js").HeldAttachment | null>}
 */
async function prepareAttachment(file) {
  const blob = file.type.startsWith("image/") ? await downscale(file) : file;
  if (blob === file && file.size > MAX_FILE_BYTES) {
    flashError(`✗ ${file.name || "file"} is over 30MB`);
    return null;
  }
  return { kind: blob === file ? "file" : "image", blob, name: file.name || "file" };
}

/** @param {string} sid */
function sessionTitle(sid) {
  const history = historySession.value;
  return listTitle(sessions.value.find((s) => s.id === sid) || (history?.id === sid ? history : { id: sid }));
}

export function SessionFailures() {
  if (!disposalFailures.value.length && !failedSends.value.some((m) => !m.retrying)) return null;
  return html`<div class="home-failures">
    ${disposalFailures.value.map(
      (failure) => html`<${FailureNotice}
        key=${failure.id}
        title=${failure.title}
        detail=${failure.reason}
        label="Retry"
        onClick=${failure.retry}
        onDismiss=${() => dismissDisposal(failure)}
      />`,
    )}
    <${SendNotice} />
  </div>`;
}

export function SendNotice() {
  const other = failedSends.value.findLast((m) => m.sid !== selectedId.value && !m.retrying);
  if (!other) return null;
  const view = async () => {
    const from = selectedId.value;
    const lookup = !sessions.value.some((s) => s.id === other.sid);
    const review = { id: other.sid, from, title: from && sessionTitle(from), notice: lookup ? "Checking History…" : "" };
    reviewFrom.value = review;
    open(other.sid);
    if (!lookup) return;
    // Keep the original History row intact for Back, even if both sessions are archived.
    try {
      const r = await fetch(`/history?id=${encodeURIComponent(other.sid)}`, { signal: slowTimeout() });
      if (!r.ok) throw new Error(String(r.status));
      /** @type {HistoryPayload} */
      const page = await bridgeJson(r);
      const row = page.rows.find((s) => s.id === other.sid);
      if (reviewFrom.value !== review) return;
      reviewFrom.value = { ...review, notice: "", session: row && archivedSession(row) };
      if (row?.isActive) void refreshSessions();
    } catch (err) {
      traceCatch(err);
      if (reviewFrom.value === review) reviewFrom.value = { ...review, notice: "Couldn’t check History. Reopen to try again." };
    }
  };
  const summary = other.items.length ? other.items.map((a) => a.name).join(", ") : other.text.trim().slice(0, 40);
  const missing = other.items.some((a) => !a.blob);
  return html`<${FailureNotice}
    title=${`${other.items.length ? "Upload" : "Send"} ${other.uncertain ? "unconfirmed" : "failed"} in ${other.title}`}
    detail=${`${summary} · ${missing ? "Reattach to retry" : "Saved for retry"}`}
    label="View ›" onClick=${view}
  />`;
}

/** @param {{ message: FailedMessage, retry: RetryRef, disabled: boolean, landed: boolean }} props */
export function FailedSend({ message, retry, disabled, landed }) {
  const { title, text, items, reason, uncertain } = message;
  const missing = items.some((a) => !a.blob);
  const [discard, setDiscard] = useState(false);
  /** @param {File | undefined} file @param {import("./failed-sends.js").Attachment} item */
  async function reattach(file, item) {
    if (!file) return;
    const added = await prepareAttachment(file);
    if (!added || !failedSends.value.includes(message)) return;
    if (added.name !== item.name || added.kind !== item.kind) return flashError(`✗ Choose ${item.name}`);
    Object.assign(item, added);
    failedSends.value = [...failedSends.value];
  }
  function resend() {
    if ((uncertain || landed) && !confirm("This message may have arrived. Send it again?")) return;
    retry.current?.(message);
  }
  return html`<div class="failed-send">
    <div class="failure-title" role="alert">${warningIcon}
      ${`${items.length ? "Upload" : "Send"} ${uncertain || landed ? "unconfirmed" : "failed"} in ${title}`}
    </div>
    <div class="failure-detail">${landed ? "A matching message is already in the thread." : uncertain ? `${reason} · Check the thread before sending again.` : reason}</div>
    ${items.map(
      (a) => html`<div class="failure-file">
      <span>${a.name}</span>
      ${
        !a.blob &&
        html`<label>Reattach<input hidden type="file" onChange=${(
          /** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e,
        ) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          void reattach(file, a);
        }}/></label>`
      }
    </div>`,
    )}
    ${text && html`<div class="failure-text">${text}</div>`}
    <div class="failure-actions">
      ${
        discard
          ? html`<button onClick=${() => setDiscard(false)}>Cancel</button>
            <button class="discard" onClick=${() => forgetFailed(message)}>Discard message</button>`
          : html`<button onClick=${() => setDiscard(true)}>Discard</button>
            <button class="primary" disabled=${disabled || missing || sendInFlight(message.sid)} onClick=${resend}>Retry here</button>`
      }
    </div>
  </div>`;
}

// --- Composer drafts ---------------------------------------------------------
// Per-session draft persisted to localStorage, so leaving the detail view (the
// composer unmounts), an app reload, or an iOS PWA eviction never loses typed-but-
// unsent text. Written from syncHasText — the one choke point every el.value
// mutation already calls — so sending (value → "") clears the entry for free.
// Best-effort: storage failures are swallowed. Bounded to the newest 20 sessions.
const DRAFTS_KEY = "claude0-drafts";
/** @returns {Record<string, { text: string, at: number }>} */
function readDrafts() {
  /** @type {Record<string, { text: string, at: number }>} */
  const drafts = {};
  try {
    for (const [sid, d] of storedEntries(DRAFTS_KEY))
      if (d && typeof d === "object" && "text" in d && typeof d.text === "string" && "at" in d && typeof d.at === "number")
        drafts[sid] = { text: d.text, at: d.at };
  } catch (err) {
    traceCatch(err);
    /* unreadable — no drafts */
  }
  return drafts;
}
/**
 * The entries of the object stored under `key`, each value unchecked; none when the key
 * is unset or holds something else.
 * @param {string} key
 * @returns {[string, unknown][]}
 */
function storedEntries(key) {
  const v = JSON.parse(localStorage.getItem(key) || "null");
  return v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : [];
}
// The Mac draft text "use" copied into each session's composer. The Mac-draft row stays
// hidden for that text until the user empties the composer or the Mac draft changes, and a
// send carries it as `usedDraft` so the bridge cuts the Mac copy instead of stashing it.
const MAC_USED_KEY = "claude0-mac-used";
// A sent copy stops belonging to the draft immediately. Hide the row until the
// stream updates the box, including across a composer remount during the request.
/** @type {Map<string | null, string>} */
const sentMacUsed = new Map();
/** @returns {Record<string, string>} */
function readMacUsed() {
  /** @type {Record<string, string>} */
  const used = {};
  try {
    for (const [sid, text] of storedEntries(MAC_USED_KEY)) if (typeof text === "string") used[sid] = text;
  } catch (err) {
    traceCatch(err);
    /* unreadable — nothing marked used */
  }
  return used;
}
// The bridge's line breaks in a draft are inferred from the pane's width (draftText), so a
// resized pane re-reads the same draft differently: compare it whitespace-free, as the
// bridge does (sameText in core/session-api.ts).
/** @param {string} a @param {string} b */
function sameDraftText(a, b) {
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}
/** @param {string | null} sid @param {string} text */
function setMacUsed(sid, text) {
  if (!sid) return;
  try {
    const used = readMacUsed();
    if (text) used[sid] = text;
    else delete used[sid];
    localStorage.setItem(MAC_USED_KEY, JSON.stringify(used));
  } catch (err) {
    traceCatch(err);
  }
}
/** @param {string | null} sid @param {string} text */
function saveDraft(sid, text) {
  if (!sid) return;
  try {
    const drafts = readDrafts();
    if (text.trim()) drafts[sid] = { text, at: Date.now() };
    else delete drafts[sid];
    const ids = Object.entries(drafts)
      .sort(([, a], [, b]) => b.at - a.at)
      .map(([id]) => id);
    for (const id of ids.slice(20)) delete drafts[id];
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch (err) {
    traceCatch(err);
  }
}

// Free-text composer — available in any state (TUI parity: the bridge sends keys to
// the pane regardless of status; Claude queues input while running, accepts it at the
// prompt). Sent text shows immediately as an optimistic bubble until the transcript
// catches up. Enter sends, Shift+Enter / the multiline keyboard inserts a newline.
/** @param {{ disabled: boolean, status: import("../../types").SessionRow["status"] | undefined, retry: RetryRef }} props */
export function Composer({ disabled, status, retry }) {
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  // The Return-twice submit runs a `send` bound when the textarea was last replaced, so
  // `send` reads the status through this ref, never its own stale closure.
  const statusNow = useRef(status);
  statusNow.current = status;
  const enterArmed = useRef(false); // true after a plain Enter — a second one submits
  const enterShift = useRef(false); // e.shiftKey of the latest Enter keydown
  const shiftRun = useRef(false); // inside a Shift+Enter run — suppress submit until a keystroke
  const enterBoundTo = useRef(/** @type {HTMLTextAreaElement | null} */ (null)); // the textarea the native Enter listeners are on
  const pasteWasEmpty = useRef(false); // pre-paste field emptiness (input's e.data is null for pastes)
  const [hasText, setHasText] = useState(false); // drives the Stop⇄Send toggle; uncontrolled textarea
  const [, bumpMacUsed] = useState(0); // re-render after MAC_USED_KEY changes
  const macUsed = (selectedId.value && readMacUsed()[selectedId.value]) || sentMacUsed.get(selectedId.value) || "";
  const stopArmed = useRef(false); // first Stop tap arms; a second within 3s fires (double-tap confirm)
  const disarmTimer = useRef(/** @type {number | undefined} */ (undefined));
  // Bash mode: a typed leading "!" flips the composer into command mode — the "!" lifts
  // out of the text into an in-field glyph. `bashRef` mirrors the state for the native
  // listeners.
  const [bashMode, setBashMode] = useState(false);
  const bashRef = useRef(false);
  const fadeText = useRef(false); // a flip is pending: fade the restyled text in once it paints
  // "/" slash-command menu. Kept in a ref (not state) so the once-attached native
  // beforeinput/keydown listeners below never read stale values; `rerender` repaints.
  // front: opened from the composer button's "All skills" — a pick goes to the draft's front.
  /** @type {{ open: boolean, filtered: SlashCommand[], active: number, front: boolean }} */
  const slashStart = { open: false, filtered: [], active: 0, front: false };
  const slash = useRef(slashStart);
  const slashCache = useRef(/** @type {Map<string, SlashCommand[]>} */ (new Map())); // sid → fetched command list (one fetch per session)
  const [, forceRender] = useState(0);
  const rerender = () => forceRender((n) => (n + 1) & 0xffff);
  const sid = selectedId.value; // read in render so the component re-subscribes on session switch
  // Dictation. The button face: "idle" | "warm" (acquiring the mic) | "rec" | "busy".
  // `dict` holds the take's state machine in a ref so async steps never read stale state:
  // phase "idle" → "arming" (acquiring the mic) → "recording" → "busy" (transcribing).
  const [dictFace, setDictFace] = useState("idle");
  const [cleaning, setCleaning] = useState(0); // cleanups in flight — the mic shows a peach ring
  /** @type {{ phase: string, sid: string | null, recorder: ReturnType<typeof startRecorder> | null, liveAt: number, timer: number | undefined, stopMeter: ReturnType<typeof startMeter> | null, releaseWake?: () => void }} */
  const dictStart = { phase: "idle", sid: null, recorder: null, liveAt: 0, timer: undefined, stopMeter: null };
  const dict = useRef(dictStart);
  const dictations = useRef(/** @type {Dictated[]} */ ([])); // { raw, final } inserted into this draft — logged on send
  function grow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 100) + "px"; // the CSS max-height
  }
  // The textarea is uncontrolled, so hasText must be resynced at EVERY site that mutates
  // el.value — onInput fires for keystrokes, but selectSlash() and the draft restore
  // assign el.value directly (no native input event). Call this at all of them. The same
  // every-mutation invariant makes it the one place the persisted draft stays current.
  function syncHasText() {
    const el = ref.current;
    setHasText(!!(el && el.value.trim()));
    // In bash mode the "!" lives in the glyph, not the value — persist the full send
    // string so the draft survives a reload as the literal `!cmd` text.
    if (el) saveDraft(selectedId.value, bashRef.current && el.value ? "!" + el.value : el.value);
  }
  /** @param {string} text */
  function markMacUsed(text) {
    sentMacUsed.delete(selectedId.value);
    setMacUsed(selectedId.value, text);
    bumpMacUsed((n) => n + 1);
  }
  // Flip the composer's bash mode on the same textarea node: the flip only restyles it
  // and swaps its attributes. Moving focus to a fresh autocorrect-off field made iPadOS
  // drop and re-raise the keyboard twice (viewport trace, 2026-12-18), so the field keeps
  // focus — and iOS reads autocorrect only at focus, so it stays as it was until the
  // keyboard next opens (ADR 12).
  /** @param {boolean} bang @param {string} text @param {boolean} focus */
  function flipBashMode(bang, text, focus) {
    bashRef.current = bang;
    fadeText.current = true;
    setBashMode(bang);
    const el = ref.current;
    if (!el) return;
    // A pasted `! cmd` would otherwise show its separator space after the glyph.
    el.value = bang ? text.trimStart() : text;
    grow();
    syncHasText();
    if (focus) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }
  /** @param {string} text */
  function enterBash(text) {
    flipBashMode(true, text, true);
  }
  /** @param {{ text?: string, focus?: boolean }} [opts] */
  function exitBash({ text = "", focus = true } = {}) {
    flipBashMode(false, text, focus);
  }
  // Assign the textarea wholesale and resync everything derived from it (height,
  // Stop⇄Send toggle, persisted draft, bash mode). A text starting with "!" re-enters
  // bash mode — a bash draft is saved/restored as the full `!cmd` send string, and the
  // send string is identical either way, so the mode is purely presentational to restore.
  /** @param {string} text @param {{ focus?: boolean }} [opts] */
  function setComposerText(text, opts = {}) {
    const bang = text.startsWith("!");
    if (bang !== bashRef.current) return flipBashMode(bang, bang ? text.slice(1) : text, !!opts.focus);
    const el = ref.current;
    if (!el) return;
    el.value = bang ? text.slice(1).trimStart() : text;
    grow();
    syncHasText();
  }
  function disarmStop() {
    clearTimeout(disarmTimer.current);
    if (stopArmed.current) {
      stopArmed.current = false;
      rerender();
    }
  }
  // Double-tap Stop: first tap arms (relabels), a second within 3s interrupts. Unless
  // Claude's queue will auto-submit (below), firing sets an optimistic "ready" STATUS
  // OVERLAY so the button becomes Send this frame — the
  // overlay is applied over every incoming payload, so a snapshot computed pre-interrupt
  // can't flicker Stop back; it retires when the server shows non-running, or expires.
  // A bare POST (not action(), which would immediately refetch) sends the interrupt; the
  // server's reconciler pushes the real "ready" ~1.5-3s later.
  function onStop() {
    if (!stopArmed.current) {
      stopArmed.current = true;
      rerender();
      clearTimeout(disarmTimer.current);
      disarmTimer.current = setTimeout(disarmStop, 3000);
      return;
    }
    clearTimeout(disarmTimer.current);
    stopArmed.current = false;
    const id = selectedId.value;
    if (!id) return;
    // With messages in Claude's input queue, Escape never reverts: the queue auto-submits
    // as the next prompt and the session keeps running (docs/pane-input.md § Interrupts).
    // Its record looks like a revert (or is off-branch entirely), so arm nothing. Our copy of
    // the queue lags a just-sent message, so its send's `queued` answer counts too until the
    // message lands — here if it already came back, else it disarms in `send()`.
    // The bridge's answer reads Claude's queue as it stood at the Escape, which our copy
    // lags in both directions (a dequeue at turn end too), so it corrects this guess below.
    const sentQueued = () => {
      const last = lastSentText.get(id);
      return !!last?.queued && pendingSends.value.some((p) => p.text === last.text);
    };
    const sentAtTap = sentQueued();
    const queued = (transcript.value?.queuedPending?.length ?? 0) > 0 || sentAtTap;
    // Arm restore-on-interrupt: if the refetched transcript shows the last-sent message
    // fell off the active branch, it comes back into the composer (see interruptRestore).
    const arm = () => {
      setStatusOverlay(id, "ready");
      const last = lastSentText.get(id);
      const lastText = last?.text;
      if (!last || !lastText) return;
      const after = last.after;
      interruptRestore.value = { sessionId: id, text: lastText, after, settleAt: Date.now() + 3000, until: Date.now() + 8000 };
      // Re-check at the grace mark: a prompt that never reached the JSONL changes no file,
      // so no push would arrive to resolve the restore before it expires.
      setTimeout(() => interruptRestore.value?.sessionId === id && refreshTranscript(), 3100);
    };
    if (!queued) arm();
    // Focus NOW, inside the tap gesture — iOS only raises the keyboard for a focus that
    // is gesture-driven, and the restore resolves ~2s too late to qualify (it may also be
    // armed late, on the bridge's answer). The prefill then lands in an already-focused
    // box. If the restore never fires, the raised keyboard is still where an interrupting
    // user is headed next.
    if (lastSentText.get(id)?.text && ref.current) ref.current.focus();
    const restore = (/** @type {string} */ reason) => {
      flashError(`✗ ${reason}`);
      clearStatusOverlay(id); // failed → the true "running" resurfaces (Stop returns)
      interruptRestore.value = null; // the turn keeps running — nothing was handed back
    };
    fetch(`/sessions/${encodeURIComponent(id)}/interrupt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then(async (r) => {
        /** @type {Partial<ActionReply>} */
        let d;
        try {
          d = await bridgeJson(r);
        } catch (err) {
          traceCatch(err);
          d = {};
        }
        return d;
      })
      .then((d) => {
        if (d && d.ok === false) return restore(d.reason || "interrupt failed");
        if (typeof d?.queued !== "boolean") return; // no read of Claude's queue — keep the guess
        // A send confirmed queued before the tap was already in the file at the bridge's
        // read, so its "not queued" means Claude took it. One confirmed after may postdate it.
        const nowQueued = d.queued || (!sentAtTap && sentQueued());
        if (nowQueued === queued) return;
        if (!nowQueued) return arm();
        if (interruptRestore.value?.sessionId === id) interruptRestore.value = null;
        clearStatusOverlay(id); // the queue auto-submits — the session keeps running
      })
      .catch((err) => {
        traceCatch(err);
        return restore(NO_RESPONSE);
      });
  }
  function closeSlash() {
    if (!slash.current.open) return;
    slash.current.open = false;
    rerender();
  }
  /** @param {string} id @returns {Promise<SlashCommand[]>} */
  async function loadSlashItems(id) {
    const cache = slashCache.current;
    const cached = cache.get(id);
    if (cached) return cached;
    try {
      const r = await fetch(`/sessions/${encodeURIComponent(id)}/skills`);
      /** @type {SlashCommand[]} */
      const data = r.ok ? await bridgeJson(r) : [];
      const list = Array.isArray(data) ? data : [];
      cache.set(id, list);
      return list;
    } catch (err) {
      traceCatch(err);
      return []; // fetch failed → menu simply never opens; composer keeps working
    }
  }
  // Fires on every keystroke (post-mutation value). This is an autocomplete aid, not a
  // command gate: it opens whenever a "/" + token is being typed at the end of the field
  // and the "/" sits at the start or right after whitespace (so paths like src/foo never
  // trigger). Closes otherwise. Selecting a row only replaces that "/"-token (see selectSlash).
  /** @param {InputEvent} [e] */
  async function onInput(e) {
    grow();
    syncHasText();
    if (macUsed && ref.current && !ref.current.value.trim()) markMacUsed("");
    disarmStop(); // typing cancels an armed Stop
    const el = ref.current;
    if (!el) return;
    // A "!" opening the draft enters bash mode — typed as its first character (into an
    // empty field, or in front of a pasted command), or pasted as the whole draft (`!cmd`
    // into an empty field; pasteWasEmpty is stamped by beforeinput, since this event's
    // e.data is null for pastes). A "!" typed anywhere else, or pasted into existing text,
    // keeps its literal meaning. The "!" lifts out of the text into the in-field glyph;
    // the send string is identical either way.
    if (!bashRef.current && e && e.inputType === "insertText" && e.data === "!" && el.selectionStart === 1 && el.value.startsWith("!")) {
      enterBash(el.value.slice(1));
      return closeSlash();
    }
    if (!bashRef.current && e && e.inputType === "insertFromPaste" && pasteWasEmpty.current && el.value.startsWith("!")) {
      enterBash(el.value.slice(1));
      return closeSlash();
    }
    if (bashRef.current) return; // no slash menu inside a shell command ("ls /tmp")
    const m = el.value.match(/(?:^|\s)\/(\S*)$/);
    if (!m || !sid) return closeSlash();
    const items = await loadSlashItems(sid);
    const m2 = el.value.match(/(?:^|\s)\/(\S*)$/); // re-validate: value may have changed during the await
    if (!m2) return closeSlash();
    const token = (m2[1] ?? "").toLowerCase();
    const filtered = items.filter((c) => c.name.toLowerCase().includes(token));
    slash.current = { open: filtered.length > 0, filtered, active: 0, front: false };
    rerender();
  }
  /** @param {SlashCommand | undefined} cmd */
  function selectSlash(cmd) {
    const el = ref.current;
    if (!el || !cmd) return;
    // Autocomplete replaces only the "/"-token being typed (the trailing /\S* the menu
    // matched on), leaving any text before it intact — e.g. "use /som" → "use /some-skill ".
    // /model and /effort are intercepted into a native selection sheet instead of being sent
    // as text — the sheet drives the arg-form change and reports Claude's confirmation.
    if (cmd.name === "model" || cmd.name === "effort") {
      if (!slash.current.front) el.value = el.value.replace(/\/\S*$/, ""); // All skills: no typed token to drop
      grow();
      syncHasText();
      slash.current.open = false;
      configSheet.value = true;
      rerender();
      return;
    }
    if (slash.current.front) return insertSkill("/" + cmd.name);
    el.value = el.value.replace(/\/\S*$/, "/" + cmd.name + " "); // trailing space closes Claude's own native / menu in-pane
    grow();
    syncHasText();
    el.focus();
    slash.current.open = false;
    rerender();
  }
  // Picked from the composer button's Attach. Choosing a file leaves bash mode (a shell
  // command takes no attachments); the typed command stays as message text.
  /** @param {File[]} files */
  function onFiles(files) {
    if (bashRef.current) leaveBashKeepingText();
    void addFiles(files);
  }
  // A copied image arrives as a clipboard file. Text paste keeps the browser default, and so
  // does a mixed clipboard (e.g. an image copied off a web page also carries text).
  /** @param {ClipboardEvent} e */
  function onPaste(e) {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    void addFiles(files);
  }
  // Images are downscaled and sent as images (Claude sees them); anything else — or an image
  // the browser can't decode — goes up as a file whose path rides in the message.
  /** @param {File[]} files */
  async function addFiles(files) {
    const owner = selectedId.value;
    /** @type {import("./failed-sends.js").HeldAttachment[]} */
    const added = [];
    for (const f of files) {
      const item = await prepareAttachment(f);
      if (item) added.push(item);
    }
    if (owner !== selectedId.value) stageFiles(owner, added);
    else if (added.length) attachments.value = [...attachments.value, ...withUrls(added)];
  }
  // Leave bash mode with the typed command kept as plain message text.
  function leaveBashKeepingText() {
    const el = ref.current;
    exitBash({ text: el ? el.value : "", focus: !!el && document.activeElement === el });
  }
  // A skill from the composer button: to the draft's front, never sent (withSkill).
  /** @param {string} name */
  function insertSkill(name) {
    const el = ref.current;
    if (!el) return;
    closeSlash();
    setComposerText(withSkill(el.value, name), { focus: document.activeElement === el });
  }
  async function openAllSkills() {
    if (!sid) return;
    const items = await loadSlashItems(sid);
    slash.current = { open: items.length > 0, filtered: items, active: 0, front: true };
    rerender();
  }
  // A touch outside the menu and the textarea closes it: an All skills menu has no typed
  // token whose deletion would, and touch devices have no Escape.
  useEffect(() => {
    if (!slash.current.open) return;
    const onDown = (/** @type {PointerEvent} */ e) =>
      !(e.target instanceof Element && e.target.closest(".slash-menu, .composer textarea")) && closeSlash();
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [slash.current.open]);
  // Empties text, attachments and bash mode; the notice's Undo puts all three back.
  function clearDraft() {
    const el = ref.current;
    if (!el) return;
    const saved = { text: bashRef.current ? "!" + el.value : el.value, items: attachments.value, dictated: dictations.current, macUsed };
    let undone = false;
    attachments.value = [];
    dictations.current = [];
    closeSlash();
    setComposerText("");
    if (macUsed) markMacUsed("");
    flashNotice("Cleared", () => {
      undone = true;
      if (selectedId.value !== sid) return;
      attachments.value = [...saved.items, ...attachments.value];
      dictations.current = saved.dictated;
      setComposerText(saved.text);
      if (saved.macUsed) markMacUsed(saved.macUsed);
    });
    setTimeout(() => !undone && saved.items.forEach((a) => URL.revokeObjectURL(a.url)), 5500);
  }
  // A tap on the composer button. Dictating from bash mode leaves it: spoken prose would
  // otherwise run as a shell command.
  function dictateTap() {
    if (bashRef.current && dict.current.phase === "idle") leaveBashKeepingText();
    void micTap();
  }
  /** @param {string} url */
  function removeAttachment(url) {
    attachments.value = attachments.value.filter((a) => a.url !== url);
    URL.revokeObjectURL(url);
  }
  // Mic tap: starts recording, the next tap stops it, transcribes and inserts at the caret.
  // A click (not pointer events) so a hardware keyboard's Space/Enter and VoiceOver work too.
  async function micTap() {
    const d = dict.current;
    if (d.phase === "idle") markTakeStart();
    if (d.phase === "recording") return finishDictation();
    if (d.phase !== "idle") return; // still acquiring the mic, or transcribing
    const owner = selectedId.value; // the take belongs to the session it was started in
    if (!owner) return;
    unlockMeter();
    d.phase = "arming";
    d.sid = owner;
    const warm = setTimeout(() => setDictFace("warm"), 150); // only if acquiring the mic takes a moment
    try {
      await ensureMic();
    } catch (err) {
      traceCatch(err);
      // Any thrown object's, not only an Error's: iOS's OverconstrainedError may not be one.
      const name = err instanceof Object && "name" in err ? err.name : undefined;
      const message = err instanceof Object && "message" in err ? err.message : undefined;
      d.phase = "idle";
      setDictFace("idle");
      void micState().then((state) => dtrace("mic-error", { name, error: String(message), ...state }));
      // A refusal has lasted until the app was relaunched (8 taps over 31 minutes on 11-29).
      if (name === "NotAllowedError") return flashError("✗ iOS refused the mic — if it keeps happening, close Portkey and reopen it");
      return flashError(`✗ mic unavailable: ${message || err}`);
    } finally {
      clearTimeout(warm);
    }
    const stream = mic.stream; // ensureMic resolves only with one kept
    if (d.phase !== "arming" || !stream) return; // the thread was left while the mic was starting
    // Only once the mic is ours: requested ahead of it in the same tap, every one of the first
    // wake locks was followed by iOS refusing the mic, which then stayed refused until a relaunch.
    d.releaseWake = holdScreenAwake();
    const track = stream.getAudioTracks()[0];
    // A call, Siri or the OS taking the mic ends or mutes the track: transcribe what was
    // captured rather than show red over a mic that hears nothing.
    if (track)
      track.onended = track.onmute = () => {
        if (dict.current.phase === "recording") void finishDictation();
      };
    d.recorder = startRecorder(stream);
    d.stopMeter = startMeter(stream);
    d.phase = "recording";
    d.liveAt = performance.now();
    setDictFace("rec");
    d.timer = setInterval(rerender, 250); // the face shows elapsed seconds
  }
  function stopDictationTimer() {
    const d = dict.current;
    clearInterval(d.timer);
    d.timer = undefined;
    // A take the meter heard nothing of: a dead analyser, or a muted or wrong mic.
    if (d.stopMeter && d.stopMeter() === 0) dtrace("meter-silent", { ctx: meter.state });
    d.stopMeter = null;
    d.releaseWake?.();
  }
  async function finishDictation() {
    const d = dict.current;
    const recorder = d.recorder;
    const forSid = d.sid;
    if (!recorder || !forSid) return; // set together when the take started recording
    d.phase = "busy";
    stopDictationTimer();
    setDictFace("busy");
    const spokeMs = d.liveAt ? performance.now() - d.liveAt : 0;
    const { blob, why, chunks, state } = await recorder.stop();
    d.recorder = null;
    const done = () => {
      d.phase = "idle";
      setDictFace("idle");
    };
    if (spokeMs < 500) {
      done();
      return flashNotice("Too short — nothing recorded");
    }
    if (blob.size < 1024) {
      // iOS can leave the kept stream "live" and unmuted yet delivering nothing, so ensureMic
      // keeps it and every take records 0 chunks (3 in a row on 12-20). Dropping it makes the
      // next tap acquire a fresh one. Read the track's state first: stopping it ends it.
      const was = await micState();
      if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
      mic.stream = null;
      done();
      dtrace("empty-recording", { bytes: blob.size, type: blob.type, why, chunks, state, spokeMs: Math.round(spokeMs), ...was });
      return flashError("✗ the recording came out empty — tap the mic again");
    }
    const fd = new FormData();
    fd.append("audio", blob, "dictation");
    fd.append("mic", (mic.stream && mic.stream.getAudioTracks()[0]?.label) || "");
    // Beyond the route's own refusals: no response at all, or the status of an unparseable reply.
    /** @type {import("../../types").DictateResponse | import("../../types").DictateRefusal | { ok: false, reason: typeof NO_RESPONSE | `${number}` }} */
    let res;
    // A dropped connection or a failed upstream call is retried with the same recording, so
    // a network blip never means saying it all again. A 4xx (no audio, bad id) is final; no
    // response at all keeps retrying for DICTATION_OFFLINE_MS.
    const t0 = Date.now();
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      try {
        const r = await fetch(`/sessions/${encodeURIComponent(forSid)}/dictate`, {
          method: "POST",
          body: fd,
          signal: AbortSignal.timeout(60_000),
        });
        status = r.status;
        try {
          res = await bridgeJson(r);
        } catch (err) {
          traceCatch(err);
          res = { ok: false, reason: `${r.status}` };
        }
      } catch (err) {
        traceCatch(err);
        res = {
          ok: false,
          reason: err instanceof Object && "name" in err && err.name === "TimeoutError" ? "transcribe-failed" : NO_RESPONSE,
        };
      }
      const reason = "reason" in res ? res.reason : undefined;
      const offline = reason === NO_RESPONSE && Date.now() - t0 < DICTATION_OFFLINE_MS;
      if (res.ok || (status >= 400 && status < 500) || (attempt >= DICTATION_ATTEMPTS && !offline)) break;
      if (attempt === DICTATION_ATTEMPTS) flashNotice("No connection — the recording is kept and retried");
      dtrace("retry", { attempt, status, reason });
      await new Promise((r) => setTimeout(r, Math.min(attempt * 1500, 15_000)));
    }
    done(); // the mic is free again while cleanup runs
    if (!res.ok) return flashError(`✗ ${reasonText(res, "")}`);
    if (!res.text) return flashNotice("Heard nothing — check the mic and try again");
    if (selectedId.value === forSid && liveComposer.land && liveComposer.land(forSid, res)) return;
    const prev = (readDrafts()[forSid] || {}).text || "";
    saveDraft(forSid, prev ? `${prev.replace(/\s+$/, "")} ${res.text}` : res.text);
    flashNotice("Dictation saved to the draft of the session you dictated in");
  }
  // Lands a transcript in this composer, which shows `forSid` — possibly not the composer
  // that recorded it (see liveComposer). False when there's no box to land in.
  /**
   * @param {string} forSid
   * @param {import("../../types").DictateResponse} res
   */
  function landDictation(forSid, res) {
    if (!ref.current) return false;
    // Typing "!" mid-take turned the box into a bash command; prose there would run as one.
    if (bashRef.current) return (flashError("✗ dictation not inserted: the composer is in bash mode"), true);
    const entry = { id: res.id, raw: res.text, final: res.text };
    insertDictation(res.text);
    dictations.current.push(entry);
    if (res.id) void cleanDictation(forSid, res.id, entry);
    return true;
  }
  // Append to the end of the box, spaced from what's there — never at the caret, which a
  // tap mid-message leaves behind and which put dictations mid-message.
  /** @param {string} text */
  function insertDictation(text) {
    const el = ref.current;
    if (!el) return; // landDictation checked the box is there
    const before = el.value;
    el.value = before + (before && !/\s$/.test(before) ? " " : "") + text;
    el.setSelectionRange(el.value.length, el.value.length);
    grow();
    syncHasText();
  }
  // Swap the raw transcript for the cleaned text — only while it's still in the box exactly
  // as inserted, so an edit made during the cleanup always wins. Every outcome flashes, so
  // "finished, nothing to fix" never looks like "still running".
  /** @param {string} forSid @param {string} id @param {Dictated} entry */
  async function cleanDictation(forSid, id, entry) {
    /** @type {DictationCleanup | Refusal | null} */
    let res;
    setCleaning((n) => n + 1);
    try {
      const r = await fetch(`/dictation/${encodeURIComponent(id)}/clean`, { method: "POST", signal: AbortSignal.timeout(45_000) });
      res = await bridgeJson(r);
    } catch (err) {
      traceCatch(err);
      res = null; // the raw transcript stays — cleanup is an improvement, not a requirement
    } finally {
      setCleaning((n) => n - 1);
    }
    const el = ref.current;
    // Sent already, or dictated into another session's draft: nothing here to report on.
    if (!dictations.current.includes(entry) || selectedId.value !== forSid || !el) return;
    if (!res || !res.ok || !res.text) return flashNotice("Cleanup failed — kept as dictated");
    if (res.guarded) return flashNotice("Cleanup dropped words — kept as dictated");
    if (res.text === entry.raw) return flashNotice("✓ Cleanup: nothing to fix");
    const at = el.value.indexOf(entry.raw);
    if (at < 0 || el.value.indexOf(entry.raw, at + 1) >= 0) return flashNotice("Cleanup not applied — the text was edited");
    // Keep the caret where the user is: past the dictation it shifts by the length change,
    // inside it lands at the cleaned text's end, before it stays put.
    const rawEnd = at + entry.raw.length;
    const shift = (/** @type {number} */ p) => (p >= rawEnd ? p + res.text.length - entry.raw.length : p > at ? at + res.text.length : p);
    const [selStart, selEnd] = [el.selectionStart, el.selectionEnd];
    el.value = el.value.slice(0, at) + res.text + el.value.slice(rawEnd);
    if (document.activeElement === el) el.setSelectionRange(shift(selStart), shift(selEnd));
    entry.final = res.text;
    grow();
    syncHasText();
    const changes = wordChanges(entry.raw, res.text);
    flashNotice(
      changes.length
        ? `Fixed: ${changes.slice(0, 3).join(", ")}${changes.length > 3 ? ` (+${changes.length - 3})` : ""}`
        : "✓ Cleanup: punctuation and layout",
    );
  }
  // What dictation inserted vs what was finally sent (tuning signal). Hand fixes it learned
  // as mis-hearings come back a few seconds later; a wrong one is undone from the notice.
  /** @param {string} forSid @param {string} sent @param {Dictated[]} list */
  function logDictations(forSid, sent, list) {
    if (!list.length) return;
    fetch("/dictation/outcome", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(/** @satisfies {DictationOutcomeRequest} */ ({ sessionId: forSid, dictations: list, sent })),
      signal: slowTimeout(), // the bridge answers after its term checks (≤20s); the default 12s would read as offline
    })
      .then(/** @returns {Promise<DictationOutcome | Refusal>} */ (r) => bridgeJson(r))
      .then((reply) => {
        const learned = "reason" in reply ? undefined : reply.learned;
        if (!learned?.length) return;
        const forget = () =>
          void fetch("/dictation/forget", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(/** @satisfies {DictationForgetRequest} */ ({ pairs: learned })),
          })
            .then((r) => (r.ok ? flashNotice("Forgotten") : flashError("✗ Couldn't forget it")))
            .catch((err) => {
              traceCatch(err);
              return flashError("✗ Couldn't forget it");
            });
        flashNotice(`Learned: ${learned.map((p) => `${p.heard} → ${p.meant}`).join(", ")}`, forget);
      })
      .catch((err) => {
        traceCatch(err);
      });
  }
  function send() {
    const el = ref.current;
    if (!el) return;
    // Bash mode sends the full `!cmd` string (the glyph's "!" re-attached, command
    // trimmed so the optimistic bubble matches the folded turn's trimmed command) — the
    // pane enters shell mode from the literal text, exactly as if typed there. A bare
    // "!" with no command is nothing to send.
    const text = bashRef.current ? "!" + el.value.trim() : el.value;
    const items = attachments.value;
    if ((bashRef.current ? !el.value.trim() : !text.trim()) && items.length === 0) return;
    const sid = selectedId.value;
    if (!sid) return;
    // Read at send time: the Return-twice submit runs a `send` bound when the textarea was last replaced.
    const usedDraft = readMacUsed()[sid];
    const dictated = dictations.current;
    const after = newestTurnAt(transcript.value?.turns);
    const message = { id: crypto.randomUUID(), sid, title: sessionTitle(sid), text, items: withoutUrls(items), usedDraft, dictated, after };
    if (!beginSend(message, selectedId.value)) return;
    if (usedDraft) {
      sentMacUsed.set(sid, usedDraft);
      setMacUsed(sid, "");
    }
    attachments.value = [];
    for (const item of items) URL.revokeObjectURL(item.url);
    dictations.current = [];
    el.value = "";
    grow();
    syncHasText();
    closeSlash(); // a programmatic clear fires no input event, so onInput can't close it
    el.blur(); // drop focus so the soft keyboard dismisses on submit
    // Exit bash mode after dispatch; no refocus — the blur above dismissed the keyboard.
    if (bashRef.current) exitBash({ focus: false });
    void deliver(message, after);
  }
  // Retry uses the same delivery and interrupt path, without reading or clearing
  // the live draft. A decision or a session switch may have unmounted this box.
  useLayoutEffect(() => {
    retry.current = (message) => {
      if (!disabled && sid === selectedId.value && beginSend(message, sid)) void deliver(message);
    };
    return () => (retry.current = null);
  }, [sid, disabled]);
  // Each optimistic bubble tracks its own attempt. The saved message must still
  // recognize the original send, even if a later retry was definitely refused.
  /** @param {SendableMessage} message */
  async function deliver(message, after = newestTurnAt(transcript.value?.turns)) {
    const { sid, text, items, usedDraft, dictated } = message;
    /** @type {`/sessions/${string}/message`} */
    const url = `/sessions/${encodeURIComponent(sid)}/message`;
    // Optimistic status: a delivered message means the turn is (about to be) running —
    // don't wait for the server's recompute to say so. Retires on confirmation/expiry.
    // A prompt to an idle session opens a new exchange; until it lands the thread's live
    // row must not take over the previous one (`liveOwned`). Read before the overlay below.
    const fresh = statusNow.current !== "running" && statusNow.current !== "waiting";
    const revertStatus = setStatusOverlay(sid, "running");
    /** @param {import("./actions.js").ActionFailure} failure */
    function onFailure(failure) {
      revertStatus();
      if (usedDraft && sentMacUsed.get(sid) === usedDraft) sentMacUsed.delete(sid);
      keepFailed(message, { ...failure, uncertain: message.uncertain || failure.uncertain });
    }
    function onSuccess() {
      forgetFailed(message);
      logDictations(sid, text, dictated);
    }
    if (items.length === 0) {
      /** @type {import("./state.js").PendingSend} */
      const entry = { text, after, sentAt: Date.now(), fresh };
      if (text.trim().startsWith("!")) sentBangs.add(text.trim().slice(1).trim());
      sendOrder.set(bangKey(text), Date.now());
      pendingSends.value = [...pendingSends.value, entry];
      const candidate = { text, after, queued: false };
      lastSentText.set(sid, candidate);
      const ok = await action(url, /** @satisfies {MessageRequest} */ ({ text, usedDraft }), { pushed: true, onFailure });
      if (!ok) {
        pendingSends.value = pendingSends.value.filter((p) => p !== entry);
        if (lastSentText.get(sid) === candidate) lastSentText.delete(sid);
        return;
      }
      onSuccess();
      entry.ackMs = Date.now() - entry.sentAt; // the bridge typed it — read by sendWait on retire
      pendingSends.value = [...pendingSends.value]; // same entries, repainted solid
      // Claude queued it, so a Stop tapped meanwhile auto-submitted it: nothing comes back,
      // and the session is still running.
      const ir = interruptRestore.value;
      if (ok.queued) candidate.queued = true;
      if (ok.queued && ir?.sessionId === sid && ir.text === text) {
        interruptRestore.value = null;
        clearStatusOverlay(sid);
      }
      const command = text.trim().startsWith("!") || isSlashCommand(text);
      if ((ok.queued || command) && pendingSends.value.includes(entry)) {
        const delivered = { queued: !!ok.queued, ...(command && { deliveredAt: Date.now() }) };
        pendingSends.value = pendingSends.value.map((p) => (p === entry ? { ...p, ...delivered } : p));
      }
      return;
    }
    // Attachment send: multipart upload + an optimistic copy of the turn (thumbnails, file
    // chips, caption) that the transcript refresh retires once the real turn lands.
    const fd = new FormData();
    fd.append("text", text);
    if (usedDraft) fd.append("usedDraft", usedDraft);
    const images = items.filter((it) => it.kind === "image");
    const files = items.filter((it) => it.kind === "file");
    images.forEach((it, i) => fd.append("image", it.blob, `image${i}.jpg`));
    files.forEach((it) => fd.append("file", it.blob, it.name));
    const entry = {
      text,
      urls: images.map((it) => URL.createObjectURL(it.blob)),
      files: files.map((it) => safeUploadName(it.name)),
      after,
      fresh,
    };
    pendingImageSends.value = [...pendingImageSends.value, entry];
    // Files go up at full size: a slow upload must not time out after the bridge has typed
    // the message, or the restored draft invites a second, duplicate send.
    const ok = await action(url, fd, {
      pushed: true,
      signal: files.length ? AbortSignal.timeout(FILE_SEND_TIMEOUT_MS) : undefined,
      onFailure,
    });
    if (ok) onSuccess();
    else if (pendingImageSends.value.includes(entry)) {
      entry.urls.forEach(URL.revokeObjectURL);
      pendingImageSends.value = pendingImageSends.value.filter((e) => e !== entry);
    }
  }
  // Bash mode's no-autocorrect attributes, set as attributes on whichever textarea is current.
  // Not Preact props: Preact writes these as DOM properties, where clearing one turns
  // spellcheck/autocorrect off instead of back to the default.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    /** @type {[string, string][]} */
    const attrs = [
      ["autocorrect", "off"],
      ["spellcheck", "false"],
      ["autocomplete", "off"],
    ];
    for (const [name, off] of attrs) {
      if (bashMode) el.setAttribute(name, off);
      else el.removeAttribute(name);
    }
  });
  // After a flip: re-measure (the flip's own grow() saw the outgoing font), and fade the text
  // and placeholder in so the font, size and glyph-offset change doesn't jump.
  useLayoutEffect(() => {
    grow();
    if (!fadeText.current) return;
    fadeText.current = false;
    ref.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  }, [bashMode]);
  // Enter handling via NATIVE listeners (not Preact props) so the binding is unambiguous on
  // iOS. We act on `beforeinput` (inputType insertLineBreak/Paragraph) — the reliable Return
  // signal across iOS soft keyboards and hardware keyboards.
  //
  // Shift is read from the Enter keydown's e.shiftKey (requires autocapitalize="none", else
  // iOS autocapitalize spuriously sets it true on the Enter right after a newline). BUT iOS
  // only honors a HELD Shift for the FIRST Enter — it drops the modifier afterward, so a
  // held Shift+Enter ×N reports shiftKey:true once then false. We can't detect those later
  // Enters as shifted. So instead: a Shift+Enter starts a "shift run" (shiftRun) that treats
  // every following Enter as a newline (never submit) until a real keystroke ends the run.
  // Consequence: to submit right after a Shift+Enter without typing, use the Send button.
  //
  // Plain Enter (no shift run) inserts a newline and arms; a second consecutive plain Enter
  // submits (stripping that newline). Never submits an empty message.
  //
  // Bound to whichever textarea is current, not once: an in-place session switch can rebuild
  // the whole `.composer` row (seen with the session-keyed MacDraftRow beside it). A new node,
  // or a new session, starts with no Enter armed.
  useEffect(() => {
    const el = ref.current;
    if (!el || el === enterBoundTo.current) return;
    enterBoundTo.current = el;
    enterArmed.current = false;
    shiftRun.current = false;
    const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
      const s = slash.current;
      if (s.open && s.filtered.length) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          s.active = Math.min(s.active + 1, s.filtered.length - 1);
          return rerender();
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          s.active = Math.max(s.active - 1, 0);
          return rerender();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          return closeSlash();
        }
      }
      if (e.key === "Enter") enterShift.current = e.shiftKey; // fires before beforeinput
      // Backspace on an empty bash field deletes the glyph — i.e. leaves bash mode.
      if (bashRef.current && e.key === "Backspace" && el.value === "") {
        e.preventDefault();
        exitBash();
      }
    };
    const onBeforeInput = (/** @type {InputEvent} */ e) => {
      // Pre-mutation snapshot for onInput's paste-into-empty bash-mode check.
      if (e.inputType === "insertFromPaste") pasteWasEmpty.current = el.value === "";
      // Slash menu open: Enter picks the highlighted row instead of newline/submit. Reset the
      // Enter state machine so no stale arm/run leaks across the menu.
      const s = slash.current;
      if (s.open && s.filtered.length && (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph")) {
        e.preventDefault();
        enterArmed.current = false;
        shiftRun.current = false;
        selectSlash(s.filtered[s.active]);
        return;
      }
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") {
        shiftRun.current = false; // a real keystroke (typing/delete) ends the shift run...
        enterArmed.current = false; // ...and breaks the double-Enter run
        return;
      }
      if (enterShift.current || shiftRun.current) {
        // A genuine Shift+Enter, or a held-Shift continuation iOS stripped the modifier from:
        // newline, never submit.
        shiftRun.current = true;
        enterArmed.current = false;
        return;
      }
      if (enterArmed.current && el.value.trim() !== "") {
        enterArmed.current = false;
        e.preventDefault(); // cancel the second newline
        if (sendInFlight(selectedId.value)) return flashNotice("Still sending the previous message");
        el.value = el.value.replace(/\n$/, ""); // drop the newline the first Enter added
        send();
      } else {
        enterArmed.current = true;
      }
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("beforeinput", onBeforeInput);
  }); // every render: a discarded node takes its listeners with it
  useEffect(() => {
    closeSlash();
    disarmStop();
    enterArmed.current = false; // else one Enter in the next session would send its draft
    shiftRun.current = false;
  }, [sid]); // reset the menu, any armed Stop and the Enter state on session switch
  useEffect(() => {
    // A turn leaving "running" (the interrupt overlay, or the turn just ending):
    // disarm so Stop never carries a stale arm into the next turn.
    if (status !== "running") disarmStop();
  }, [status]);
  useEffect(() => () => clearTimeout(disarmTimer.current), []); // clear the disarm timer on unmount
  // Load the persisted draft when the composer (re)appears for a session — mount after
  // navigating back from the list, an app reload, or a PWA eviction. On an in-place
  // switch (notification tap, fork open) the outgoing session's text is already saved
  // under its own key by syncHasText, so the box is handed to the new session wholesale:
  // leftover text is replaced rather than carried over, where the next keystroke would
  // persist it under the wrong session's draft. The prefill effect below runs after and
  // keeps precedence (a rewind's text overwrites; keepDraft yields — a draft stored for
  // this session IS the draft restore-on-interrupt must yield to).
  useLayoutEffect(() => {
    // A bash-mode draft round-trips: saved as the full `!cmd` send string, and
    // setComposerText re-enters bash mode for any `!`-leading text.
    const d = sid ? readDrafts()[sid] : undefined;
    setComposerText(d ? d.text : "");
    dictations.current = []; // they belonged to the outgoing session's draft
  }, [sid]);
  const landRef = useRef(landDictation);
  landRef.current = landDictation;
  useEffect(() => {
    /** @type {typeof landDictation} */
    const land = (forSid, res) => landRef.current(forSid, res);
    liveComposer.land = land;
    return () => {
      if (liveComposer.land === land) liveComposer.land = null;
    };
  }, []);
  // Leaving the thread or backgrounding the app mid-recording finishes the take; its text
  // lands in the session's composer if it's open again by then, else in its saved draft.
  // A mic still starting is abandoned (micTap checks the phase after acquiring).
  useEffect(() => {
    const onHide = () => void (document.hidden && dict.current.phase === "recording" && finishDictation());
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      const d = dict.current;
      if (d.phase === "recording") void finishDictation();
      else if (d.phase === "arming") d.phase = "idle";
    };
  }, []);
  // One-shot autofill after a rewind: drop the rewound message back into the box (TUI parity).
  // Guarded on sessionId so a stale prefill never lands in the wrong session's composer; the
  // steady-state/mount re-fire (value null) is a no-op.
  // Restore the draft and focus in the same render as the Chat tap, before iOS loses the gesture.
  useLayoutEffect(() => {
    const p = composerPrefill.value;
    if (!p || p.sessionId !== sid) return;
    const el = ref.current;
    // keepDraft (restore-on-interrupt): the fill yields to anything already typed — the
    // user may have started the replacement message before the restore resolved.
    if (el && !(p.keepDraft && el.value.trim())) {
      // An empty prefill ("Chat about this") exists only to focus the box and raise the
      // keyboard — writing the "" would wipe whatever is typed and delete the saved draft.
      if (p.text) setComposerText(p.text, { focus: true });
      el.focus();
      if (!p.text) el.setSelectionRange(el.value.length, el.value.length);
    }
    composerPrefill.value = null;
  }, [composerPrefill.value]);
  const macDraft = transcript.value && transcript.value.macDraft;
  // The used marker lasts until the Mac box shows a different draft. No draft at all ends it
  // only once a send carried it: before that, a dialog over the box or a
  // failed capture reads as none for a refresh.
  const macText = macDraft && macDraft.text;
  useEffect(() => {
    if (!macUsed) return;
    const sid = selectedId.value;
    if (macText ? sameDraftText(macText, macUsed) : sentMacUsed.get(sid) !== macUsed) return;
    markMacUsed("");
  }, [macText, macUsed]);
  // "use": the Mac draft goes above anything typed, as its own paragraph.
  function useMacDraft() {
    if (!macDraft) return; // the row offering "use" shows only with a draft
    const el = ref.current;
    const typed = el ? (bashRef.current && el.value ? "!" + el.value : el.value) : "";
    const draft = (macDraft.shell ? "!" : "") + macDraft.text;
    setComposerText(typed.trim() ? draft + "\n\n" + typed : draft, { focus: true });
    markMacUsed(macDraft.text);
    if (ref.current) ref.current.focus();
  }
  return html`
    <div class="composerwrap">
      ${
        slash.current.open &&
        html`<div class="slash-menu">
        ${slash.current.filtered.map(
          (c, i) => html`<div
            class=${"slash-item" + (i === slash.current.active ? " active" : "")}
            key=${c.source + ":" + c.name}
            onClick=${() => selectSlash(c)}
          >
            <span class="slash-name">/${c.name}</span>
            ${c.description && html`<span class="slash-desc">${c.description}</span>`}
          </div>`,
        )}
      </div>`
      }
      <${MacDraftRow}
        key=${selectedId.value}
        draft=${macDraft && !(macUsed && sameDraftText(macDraft.text, macUsed)) ? macDraft : null}
        typed=${hasText}
        bash=${bashMode}
        onUse=${useMacDraft}
      />
      ${
        attachments.value.length > 0 &&
        html`<div class="thumbs">
        ${attachments.value.map((a) =>
          a.kind === "file"
            ? html`<div class="thumb filechip" key=${a.url}>
                <span class="fileext">${(a.name.includes(".") ? (a.name.split(".").pop() ?? "") : "file").slice(0, 4)}</span>
                <span class="filename">${a.name}</span>
                <button class="thumbx" onClick=${() => removeAttachment(a.url)} aria-label="Remove">×</button>
              </div>`
            : html`<div class="thumb" key=${a.url}>
                <img src=${a.url} alt="" onClick=${() => (lightbox.value = a.url)} />
                <button class="thumbx" onClick=${() => removeAttachment(a.url)} aria-label="Remove">×</button>
              </div>`,
        )}
      </div>`
      }
      <div class="composer">
        <${ComposerButton}
          face=${dictFace}
          cleaning=${cleaning > 0}
          recLabel=${dictFace === "rec" ? `${Math.floor((performance.now() - dict.current.liveAt) / 1000)}s` : ""}
          canDictate=${dictationAvailable.value}
          disabled=${disabled}
          canClear=${hasText || attachments.value.length > 0 || bashMode}
          pins=${skillPins.value}
          onDictate=${dictateTap}
          onClear=${clearDraft}
          onSkill=${insertSkill}
          onAllSkills=${openAllSkills}
          onFiles=${onFiles}
        />
        <!-- The pill's padding is the wrapper's, not the textarea's: a tap there still opens the field. -->
        <div class=${bashMode ? "field bashfield" : "field"} onClick=${(/** @type {Event} */ e) => e.target === e.currentTarget && ref.current?.focus()}>
          ${bashMode && html`<span class="bangglyph" onClick=${() => exitBash()} aria-label="Leave bash mode">!</span>`}
          <textarea
            ref=${ref}
            rows="1"
            placeholder=${bashMode ? "command…" : "Message…"}
            autocapitalize="none"
            disabled=${disabled}
            onInput=${onInput}
            onPaste=${bashMode ? undefined : onPaste}
          ></textarea>
        </div>
        ${
          !hasText && attachments.value.length === 0 && status === "running" && !disabled
            ? html`<button
              class=${"stop" + (stopArmed.current ? " armed" : "")}
              onClick=${onStop}
              aria-label=${stopArmed.current ? "Confirm stop" : "Stop Claude"}
            >
              ■
            </button>`
            : html`<button class="send" disabled=${disabled || sendInFlight(sid)} onClick=${send} aria-label="Send">↑</button>`
        }
      </div>
    </div>
  `;
}

// The composer's one button (docs/portkey.md § Composer button). A tap dictates; a hold or
// a swipe up opens a menu you slide through and lift on: Clear, Attach, All skills, pinned
// skills. Lifting anywhere off a row cancels. With no dictation on the host a tap opens the
// menu instead, its rows tappable.
const CB_HOLD_MS = 260;
const CB_ICONS = {
  mic: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>`,
  clip: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9" />
  </svg>`,
  slash: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M15 4L9 20" /></svg>`,
};

// Leave the live editor unmounted while Claude waits. No keyboard, paste, send or
// dictation handlers can bypass the question, approval or dialog.
const PENDING = {
  question: ["Question pending", "Answer the question or choose Chat about this."],
  approval: ["Approval pending", "Choose Allow or Deny to continue."],
  dialog: ["Dialog pending", "Choose an option or Dismiss to continue."],
};
/** @param {{ kind: keyof typeof PENDING }} props */
export function PendingComposer({ kind }) {
  const sid = selectedId.value;
  const draft = sid ? readDrafts()[sid]?.text : undefined;
  const mic = dictationAvailable.value;
  const [hint, reason] = PENDING[kind];
  return html`
    <div class="composer paused">
      <div class="cbwrap">
        <button class="cbtn" aria-label=${mic ? "Dictate" : "Composer actions"} disabled>${mic ? CB_ICONS.mic : "＋"}</button>
      </div>
      <div class="field" role="textbox" aria-label="Message" aria-disabled="true" aria-description=${reason}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
          <rect x="5" y="10.3" width="14" height="10.6" rx="2.6" />
          <path d="M8 10V7a4 4 0 1 1 8 0v3" />
        </svg>
        <span class=${draft ? "saved" : "hint"}>${draft || hint}</span>
      </div>
      <button class="send" aria-label="Send" disabled>↑</button>
    </div>
  `;
}

/** @returns {el is HTMLElement} */
const isTextField = (/** @type {EventTarget | null | undefined} */ el) =>
  el instanceof HTMLElement && el.matches("textarea, input:not([type=checkbox]):not([type=file])");
function keepKeyboardDown() {
  const onFocus = (/** @type {FocusEvent} */ e) => {
    const t = e.target;
    if (!isTextField(t)) return;
    t.blur();
    dtrace("dictate-tap-focus", { el: `${t.tagName.toLowerCase()}.${t.className}` });
  };
  document.addEventListener("focusin", onFocus, true);
  setTimeout(() => document.removeEventListener("focusin", onFocus, true), 600);
}
/**
 * @param {{ face: string, cleaning: boolean, recLabel: string, canDictate: boolean, disabled: boolean, canClear: boolean,
 *   pins: string[], onDictate: () => void, onClear: () => void, onSkill: (name: string) => void, onAllSkills: () => void,
 *   onFiles: (files: File[]) => void }} props
 */
function ComposerButton({
  face,
  cleaning,
  recLabel,
  canDictate,
  disabled,
  canClear,
  pins,
  onDictate,
  onClear,
  onSkill,
  onAllSkills,
  onFiles,
}) {
  const [menu, setMenu] = useState(/** @type {null | "drag" | "tap"} */ (null)); // "drag" (hold/swipe, lift picks) | "tap" (rows tappable)
  const [active, setActive] = useState(/** @type {string | null | undefined} */ (null)); // the row under the finger
  const [muted, setMuted] = useState(false); // finger off the menu: lifting cancels
  const [armed, setArmed] = useState(/** @type {{ x: number, y: number } | null} */ (null)); // lifted on Attach, waiting for the picker's tap
  const wrapRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  // The voice-level ring reads --lvl, set straight on the element: a re-render per frame
  // would redraw the whole composer.
  useEffect(() => micLevel.subscribe((v) => wrapRef.current && wrapRef.current.style.setProperty("--lvl", v.toFixed(3))), []);
  const menuRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const fileRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const switchRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const g = useRef(
    /** @type {{ x0: number, y0: number, t0: number, type: string, on: string, moved: boolean, opened: boolean, focused: Element | null, timer?: number } | null} */ (
      null
    ),
  ); // the gesture in progress
  const live = face !== "idle"; // dictation in progress: a tap stops it, no menu
  const inert = disabled && !live;
  const center = () => {
    const el = wrapRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
  };
  // Inside the VISIBLE viewport: with the keyboard up iOS pans the page, and a menu anchored
  // above the button would run off the top. Rows tighten before the menu gives up its top.
  // While it pans, iOS reports visualViewport.offsetTop equal to the page scroll, so the
  // visible top in getBoundingClientRect's frame is pageTop - scrollY (as in index.html's
  // viewport diagnostics), and the fixed layer's own frame needn't be that one either.
  useLayoutEffect(() => {
    const m = menuRef.current;
    if (!m) return;
    const c = center();
    if (!c || !m.parentElement) return;
    const { r } = c;
    const layer = m.parentElement.getBoundingClientRect();
    const vv = window.visualViewport;
    const visTop = (vv ? vv.pageTop - window.scrollY : 0) + 8;
    m.classList.toggle("dense", m.offsetHeight > r.top - 10 - visTop);
    m.style.left = Math.max(6, r.left - 2) - layer.left + "px";
    m.style.top = Math.max(visTop, r.top - 10 - m.offsetHeight) - layer.top + "px";
  }, [menu]);
  const close = () => {
    setMenu(null);
    setActive(null);
    setMuted(false);
  };
  // The hidden switch ticks the haptic as a swipe up slides its thumb (a scripted click
  // never ticks on iOS — only a real switch moved by the finger). Re-arm it for the next swipe.
  const resetSwitch = () => setTimeout(() => switchRef.current && (switchRef.current.checked = false), 80);
  function open() {
    const s = g.current;
    if (!s || s.opened || live) return;
    s.opened = true;
    clearTimeout(s.timer);
    setMenu("drag");
  }
  // `before`: what had focus at pointerdown. A dictate tap closes the keyboard: left up, iOS
  // laid the page out as if it were down and the keyboard covered half the thread. A dictate
  // tap also raised the keyboard on iOS now and then (cause unconfirmed; nothing here focuses
  // the box), so a text field focused in the tap's wake is blurred and traced.
  /** @param {Element | null} [before] */
  function tap(before) {
    if (!(live || canDictate)) return setMenu("tap");
    if (isTextField(before)) before.blur();
    keepKeyboardDown();
    onDictate();
  }
  // x, y: where the finger lifted, in the fixed layer's frame (where the armed button goes).
  function fire(/** @type {string} */ act, x = 0, y = 0) {
    if (act === "clear") onClear();
    // iOS opens a file picker only from a tap's user activation, and a drag never grants one.
    else if (act === "attach") setArmed({ x, y });
    else if (act === "all") onAllSkills();
    else onSkill(act);
  }
  // The menu's box and rows where they come to rest, ignoring the open animation's transform:
  // hit-testing the drawn rows (elementFromPoint) moved them under the finger, so a flick
  // lifted on /compact's spot within ~20ms of opening fired the row above it.
  function menuBox() {
    const m = menuRef.current;
    if (!m || !m.parentElement) return null; // the menu sits in its .cblayer while open
    const layer = m.parentElement.getBoundingClientRect();
    const left = layer.left + m.offsetLeft;
    const top = layer.top + m.offsetTop;
    return { m, left, top, right: left + m.offsetWidth, bottom: top + m.offsetHeight };
  }
  /** @param {number} x @param {number} y */
  function rowAt(x, y) {
    const box = menuBox();
    if (!box) return null;
    const { m, left, top } = box;
    for (const r of m.querySelectorAll("[data-act]:not(.off)")) {
      if (!(r instanceof HTMLElement)) continue;
      const rl = left + m.clientLeft + r.offsetLeft;
      const rt = top + m.clientTop + r.offsetTop;
      if (x >= rl && x < rl + r.offsetWidth && y >= rt && y < rt + r.offsetHeight) return r;
    }
    return null;
  }
  /** @param {import("./markup.js").ElementEvent<PointerEvent>} e */
  function onPointerDown(e) {
    e.preventDefault(); // keeps the textarea focused, so the keyboard stays up for the menu (a dictate tap blurs it)
    if (inert || menu === "tap") return;
    if (e.pointerType !== "touch") wrapRef.current?.setPointerCapture(e.pointerId); // touch is captured implicitly
    g.current = {
      x0: e.clientX,
      y0: e.clientY,
      t0: performance.now(),
      type: e.pointerType,
      on: e.target.tagName,
      moved: false,
      opened: false,
      focused: document.activeElement,
    };
    g.current.timer = setTimeout(open, CB_HOLD_MS);
  }
  /** @param {PointerEvent} e */
  function onPointerMove(e) {
    const s = g.current;
    if (!s) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (!s.moved && Math.hypot(dx, dy) > 10) s.moved = true;
    // Any drag with an upward component opens it without the wait: the rows sit up and to
    // the right, so a flick at a pin leans right, and a near-vertical rule left it to the hold.
    if (!s.opened && s.moved && dy < 0) open();
    if (!s.opened || !menuRef.current) return;
    const row = rowAt(e.clientX, e.clientY);
    setActive(row ? row.dataset.act : null);
    const m = menuBox();
    const near = !!m && e.clientX >= m.left - 16 && e.clientX <= m.right + 16 && e.clientY >= m.top - 16 && e.clientY <= m.bottom + 16;
    const c = center();
    setMuted(!row && !near && !!c && Math.hypot(e.clientX - c.x, e.clientY - c.y) >= 36);
  }
  /** @param {PointerEvent} e */
  function onPointerUp(e) {
    resetSwitch();
    const s = g.current;
    g.current = null;
    if (!s) return;
    clearTimeout(s.timer);
    if (!s.opened) return s.moved ? undefined : tap(s.focused);
    const row = rowAt(e.clientX, e.clientY);
    close();
    if (!row) return;
    const layer = row.closest(".cblayer")?.getBoundingClientRect();
    if (!layer) return; // a row sits in its .cblayer
    fire(row.dataset.act ?? "", e.clientX - layer.left, e.clientY - layer.top);
  }
  function onPointerCancel() {
    resetSwitch();
    if (g.current) clearTimeout(g.current.timer);
    g.current = null;
    close();
  }
  // A drag menu closes only on its own gesture's pointerup/cancel, which reach .cbwrap through
  // the touch's implicit capture. On iOS that pointerup seems to sometimes never arrive: the
  // hold timer then opens the menu with no finger down, and the full-screen layer would swallow
  // every later touch. A fresh tap on the layer can only mean that, so it closes — on click, not
  // pointerdown: gone by then, the layer can let the tap's click land on Send (Chrome does).
  function rescue() {
    const s = g.current;
    dtrace(
      "cbmenu-rescue",
      s
        ? {
            heldMs: Math.round(performance.now() - s.t0),
            type: s.type,
            on: s.on,
            moved: s.moved,
            switchOn: !!(switchRef.current && switchRef.current.checked),
          }
        : { gesture: false },
    );
    onPointerCancel();
  }
  /** @param {string} act */
  function tapRow(act) {
    close();
    if (act === "attach")
      fileRef.current && fileRef.current.click(); // a tap: the picker may open
    else if (act) fire(act);
  }
  const rows = [
    { act: canClear ? "clear" : "", cls: canClear ? "danger" : "danger off", icon: "✕", label: "Clear" },
    null,
    { act: "attach", icon: CB_ICONS.clip, label: "Attach" },
    null,
    { act: "all", icon: "⋯", label: "All skills" },
    ...[...pins].reverse().map((p) => ({ act: p, cls: "skill", icon: CB_ICONS.slash, label: p })),
  ];
  const faceEl =
    face === "rec" ? recLabel : face === "busy" || face === "warm" ? html`<span class="spin"></span>` : canDictate ? CB_ICONS.mic : "＋";
  const label = live
    ? face === "busy"
      ? "Transcribing"
      : face === "warm"
        ? "Starting the mic"
        : "Stop dictating"
    : canDictate
      ? "Dictate; hold for more"
      : "Attach, clear and skills";
  return html`
    <div
      ref=${wrapRef}
      class="cbwrap"
      onPointerDown=${onPointerDown}
      onPointerMove=${onPointerMove}
      onPointerUp=${onPointerUp}
      onPointerCancel=${onPointerCancel}
      onContextMenu=${(/** @type {Event} */ e) => e.preventDefault()}
    >
      <button
        class=${"cbtn " + face + (cleaning && face === "idle" ? " cleaning" : "") + (menu ? " open" : "")}
        disabled=${inert}
        aria-label=${label}
        onClick=${(/** @type {MouseEvent} */ e) => e.detail === 0 && !inert && tap() /* keyboard / VoiceOver activation */}
      >
        ${faceEl}
      </button>
      <input ref=${switchRef} class="cbswitch" type="checkbox" switch tabindex="-1" aria-hidden="true" />
      <input
        ref=${fileRef}
        type="file"
        multiple
        style="display:none"
        onChange=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => {
          const files = [...(e.currentTarget.files || [])];
          e.currentTarget.value = ""; // allow re-picking the same file
          if (files.length) onFiles(files);
        }}
      />
    </div>
    ${
      menu &&
      html`<div class="cblayer" onClick=${menu === "drag" ? rescue : undefined}>
      <div class=${menu === "tap" ? "cbscrim" : "cbdim"} onPointerDown=${menu === "tap" ? close : undefined}></div>
      <div ref=${menuRef} class=${"cbmenu" + (muted ? " muted" : "")} role="menu">
        ${rows.map((r, i) =>
          r
            ? html`<button
                key=${r.label}
                role="menuitem"
                class=${"cbrow" + (r.cls ? ` ${r.cls}` : "") + (active && r.act === active ? " on" : "")}
                data-act=${r.act}
                onClick=${menu === "tap" ? () => tapRow(r.act) : undefined}
              >
                <span class="ic">${r.icon}</span><span class="nm">${r.label}</span>
              </button>`
            : html`<div class="cbsep" key=${`sep${i}`}></div>`,
        )}
      </div>
    </div>`
    }
    ${
      armed &&
      html`<div class="cblayer">
      <div class="cbscrim" onPointerDown=${() => setArmed(null)}></div>
      <button
        class="cbarmed"
        style=${`left:${Math.min(Math.max(armed.x, 90), innerWidth - 90)}px;top:${armed.y}px`}
        onClick=${() => {
          setArmed(null);
          if (fileRef.current) fileRef.current.click();
        }}
      >
        ${CB_ICONS.clip}<span>Attach</span>
      </button>
    </div>`
    }
  `;
}

// The Mac's unsent draft, one row above the composer: tag, the draft on one line, "use" at
// the thumb. Tapping the row opens the whole draft in place. A send leaves it stashed at the
// Mac (prepareInput), so the row offers nothing but "use" — or "Mac only" where the bridge
// says a copy can't stand in for the draft (`macOnly`: a paste/image placeholder, a wrapped
// shell command, a draft too tall to cut). A used copy hides the row until the composer is
// emptied or the Mac draft changes (`claude0-mac-used`). A shell draft can't share the composer with typed prose, nor prose with a typed bash
// command (the merge would leave bash mode): there "use" waits for an empty composer.
// A stash alone (its text isn't on screen) gets a notice row: the next send cuts it (`cutHeldStash`).
/** @param {{ draft: import("../../types").MacDraft | null, typed: boolean, bash: boolean, onUse: () => void }} props */
function MacDraftRow({ draft, typed, bash, onUse }) {
  const [open, setOpen] = useState(false);
  if (!draft || (!draft.text && !draft.stashed)) return null;
  if (!draft.text) {
    return html`<div class="macdraft">
      <span class="macdraft-tag">mac</span>
      <div class="macdraft-text">draft stashed · your next send cuts it</div>
    </div>`;
  }
  return html`<div class=${"macdraft" + (open ? " open" : "")} onClick=${() => setOpen(!open)}>
    <span class="macdraft-tag">mac</span>
    <div class="macdraft-text">${draft.shell ? html`<span class="macdraft-bang">!</span> ${draft.text}` : draft.text}</div>
    ${
      draft.macOnly
        ? html`<span class="macdraft-why">Mac only</span>`
        : !(typed && (draft.shell || bash)) &&
          html`<button
          class="macdraft-use"
          onClick=${(/** @type {Event} */ e) => {
            e.stopPropagation();
            setOpen(false);
            onUse();
          }}
        >use</button>`
    }
  </div>`;
}
