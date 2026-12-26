// App-wide signals and session-scoped state that more than one module reads or writes.
// State with a single owner lives in that module instead.
import { signal } from "@preact/signals";

/**
 * @typedef {import("../../types").SessionRow} SessionRow
 * @typedef {import("../../types").TranscriptPayload} TranscriptPayload
 * @typedef {{ text: string, after: number, sentAt: number, fresh: boolean, ackMs?: number, queued?: boolean, deliveredAt?: number }} PendingSend
 * @typedef {{ text: string, urls: string[], files: string[], after: number, fresh: boolean }} PendingImageSend
 * @typedef {(import("../../types").SessionTranscript & { unavailable?: undefined }) | { turns: import("../../types").SlimTurn[], unavailable: true }} SubTranscript
 */

export const authed = signal(false);
export const sessions = signal(/** @type {SessionRow[]} */ ([]));
export const selectedId = signal(/** @type {string | null} */ (null));
export const transcript = signal(/** @type {TranscriptPayload | null} */ (null));
export const bubbleWidth = signal(0); // assistant bubble content width, px; 0 until the thread measures it
export const error = signal("");
export const showHistory = signal(false);
// Opened from search, until Back or a session switch.
export const searchJump = signal(
  /** @type {{ id: string, query: string, field?: import("../../types").MatchField, snippet?: string } | null} */ (null),
);

export const historySession = signal(/** @type {SessionRow | null} */ (null)); // stand-in for a History row absent from `sessions` (>24h)
export const flash = signal(""); // transient feedback in the detail view
export const flashKind = signal(/** @type {"" | "notice"} */ ("")); // "" = error styling; "notice" = neutral
export const flashUndo = signal(/** @type {(() => void) | null} */ (null));
export const copied = signal(false);
// Optimistic user bubbles awaiting transcript catch-up.
// `fresh`: sent to an idle session, so it opens a new exchange (`liveOwned`).
// `after`: the held thread's newest turn time at tap (`newestTurnAt`, shared/sync.js). Only a
// user turn stamped after it retires the bubble.
// `queued`: the bridge saw Claude queue it. A message queued during a compaction has no text in
// its enqueue record, so it reaches `queuedPending` only once the bridge names it (`namedQueued`).
// `deliveredAt`: the bridge typed a `!cmd` or `/command`. Claude Code writes those to the
// transcript only once they finish (a /compact takes over a minute), so the bubble reads as
// sent, never "sending".
export const pendingSends = signal(/** @type {PendingSend[]} */ ([]));
// `!cmd` commands sent from here (without the "!"): Claude Code writes a queued one to the
// queue without its "!", so this is how its queue entry is told apart from a prompt.
export const sentBangs = /** @type {Set<string>} */ (new Set());
// When each text (`bangKey`) was sent from here. Orders queued and optimistic bubbles.
export const sendOrder = /** @type {Map<string, number>} */ (new Map());
export const showNewSession = signal(false);
export const showShell = signal(false);

/**
 * An open session outranks every other screen, so one opened over them (a notification tap, a
 * relaunch restore) shows at once and back returns to the screen beneath.
 * @returns {import("../../types").ClientScreen}
 */
export const screenOnTop = () =>
  selectedId.value ? "session" : showShell.value ? "shell" : showNewSession.value ? "new-session" : showHistory.value ? "history" : "home";

export const launching = signal(""); // title of the session being forked, while the request is in flight
// The picker's in-flight or failed launch.
export const pickerLaunch = signal(/** @type {{ path: string, label: string, error?: string } | null} */ (null));
// A picker launch that finished after the picker was left: Home offers to open or retry it.
export const launchNotice = signal(
  /** @type {{ label: string, repo: import("../../types").RepoEntry, sessionId?: string, error?: string } | null} */ (null),
);
export const restoring = signal(false);
// The long-pressed message.
export const menuText = signal(
  /** @type {{ text: string, upCount?: number, canCode?: boolean, copyOnly?: boolean, assistant?: boolean } | null} */ (null),
);
export const sessionMenu = signal(/** @type {SessionRow | null} */ (null)); // the session whose action sheet is open
export const configSheet = signal(false); // the model and effort picker
export const notice = signal(""); // transient toast (`notify`)
export const loadingAuth = signal(true); // boot-time auth check + initial session load
export const attachments = signal(/** @type {import("./failed-sends.js").TrayAttachment[]} */ ([])); // staged in the composer
export const pendingImageSends = signal(/** @type {PendingImageSend[]} */ ([])); // optimistic attachment bubbles (`fresh` as in pendingSends)
export const connected = signal(true); // SSE stream health
export const showAgents = signal(false);
export const openSubagent = signal(
  /** @type {{ agentId: string, description: string, agentType: string, siblings: import("../../types").SubagentSummary[] } | null} */ (
    null
  ),
);
export const subTranscript = signal(/** @type {SubTranscript | null} */ (null));
// The open single-file diff. `from`/`to`/`tier` name its changed-files tier.
export const diffView = signal(
  /** @type {{ path: string, orig?: string, from?: string, to?: string, tier?: import("../../types").TierKey } | null} */ (null),
);
export const filesView = signal(false);
// Re-renders the relative-age labels: on a quiet list no refetch would, and a row would sit at
// "2m" for an hour.
export const tick = signal(Date.now());
// The daemon's inbox snapshot is older than 10s, or absent.
export const inboxStale = signal(false);
export const dictationAvailable = signal(false); // the host has an OpenAI key
export const skillPins = signal(/** @type {string[]} */ ([])); // config ui.composerSkills

// True once a live sessions payload has been applied, so the saved list painted at boot never
// shows "inbox zero".
export const inboxAware = signal(false);

// Shows only `keepTurns` turns while a rewind is committed on the pane but not in the JSONL:
// Claude's /rewind is an in-memory checkpoint until the next send, so the transcript still
// returns the abandoned branch. Held until the file's `rev` changes.
export const rewindFloor = signal(/** @type {{ keepTurns: number, rev: string | undefined } | null} */ (null));
// One-shot composer autofill, which the Composer consumes and clears. An empty `text` only
// focuses the box. `keepDraft` puts the fill above text already there instead of replacing it.
export const composerPrefill = signal(/** @type {{ text: string, sessionId: string | null, keepDraft?: boolean } | null} */ (null));

// Reverted prompts hidden from the thread, by record timestamp as `/interrupt` named it. Claude
// Code never deletes the turn from the JSONL, so the thread would keep showing the message the
// user is re-editing. The timestamp also tells an unchanged resend from the prompt it replaces.
// A turn Claude kept stays in the thread, as it does in the terminal.
export const hiddenInterrupts = signal(/** @type {{ sessionId: string, at: string }[]} */ ([]));
// The session whose open question was just declined ("Chat about this"), so the dock flips to
// the composer before the transcript catches up.
export const clarifying = signal(/** @type {string | null} */ (null));
// The session whose approval was just decided, so its card hides before the POST returns and
// the transcript catches up.
export const deciding = signal(/** @type {string | null} */ (null));
// The question just answered. Named by toolUseId, unlike `deciding`: a different one means a new
// question arrived, whose card must show.
export const decidingQuestion = signal(/** @type {{ id: string | null, toolUseId: string } | null} */ (null));
// The dialog just answered. Named by its content: a pick in one dialog can open the next at once
// (a /model pick → the switch confirm), whose card must show.
export const decidingDialog = signal(/** @type {{ id: string | null, sig: string } | null} */ (null));

// Whether the open thread has been confirmed current since it was opened or the app
// foregrounded. Until then it may be a cached copy.
export const transcriptFresh = signal(false);
export const threadAtEnd = signal(false); // the open thread is scrolled to its end, its last line in full view

export const lightbox = signal(/** @type {{ src: string, figure?: { number: number, caption: string } } | null} */ (null)); // the image shown full-screen

// A fold toggle holds its header's screen position through the next resize, instead of the
// thread's pin throwing the reader to the end.
export const foldAnchor = { el: /** @type {HTMLElement | null} */ (null), top: 0, until: 0 };
/** @param {HTMLElement | null} el @param {number} [top] */
export function anchorFold(el, top) {
  if (!el) return;
  foldAnchor.el = el;
  foldAnchor.top = top ?? el.getBoundingClientRect().top;
  foldAnchor.until = Date.now() + 1000;
  // The reader's own scroll ends the hold: a live update within the second must not pull them back.
  const root = el.closest(".scroll");
  if (!root) return;
  const release = () => {
    if (foldAnchor.el === el) foldAnchor.el = null;
    for (const ev of ["touchstart", "wheel", "keydown"]) root.removeEventListener(ev, release);
  };
  for (const ev of ["touchstart", "wheel", "keydown"]) root.addEventListener(ev, release, { passive: true, once: true });
}
