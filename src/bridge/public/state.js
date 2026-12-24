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
export const bubbleWidth = signal(0); // assistant bubble content width, px — sizes markdown tables (table-layout.js); 0 until the thread measures it
export const error = signal("");
export const showHistory = signal(false); // History screen (the windowless archive) open
// Opened from search, until Back or a session switch.
export const searchJump = signal(
  /** @type {{ id: string, query: string, field?: import("../../types").MatchField, snippet?: string } | null} */ (null),
);

export const historySession = signal(/** @type {SessionRow | null} */ (null)); // session-shaped stand-in for a History row absent from sessions.value (>24h)
export const flash = signal(""); // transient feedback in the detail view: failures, and the notices `flashKind` marks
export const flashKind = signal(/** @type {"" | "notice"} */ ("")); // "" = error styling; "notice" = neutral
export const flashUndo = signal(/** @type {(() => void) | null} */ (null)); // an Undo on the current notice (e.g. Clear draft)
export const copied = signal(false); // transient "✓ copied" pill (clipboard success needs visible feedback)
// Optimistic user bubbles awaiting transcript catch-up.
// `fresh`: sent to an idle session, so it opens a new exchange (`liveOwned`).
// `after` is the held thread's newest turn time at tap (`newestTurnAt`, shared/sync.js) — only
// a user turn stamped after it retires the bubble. `queued`: the bridge saw Claude queue it —
// needed because a message queued during a compaction has no text in its enqueue record, so
// it reaches `queuedPending` only once the bridge names it (`namedQueued`). `deliveredAt` marks a `!cmd` or `/command` the bridge
// typed: Claude Code writes those to the transcript only once they FINISH (a /compact takes
// over a minute), so the bubble reads as sent — a `!cmd` with its running time, a /command
// plain — never "sending". An unqueued /compact renders as the live CompactingRow instead.
export const pendingSends = signal(/** @type {PendingSend[]} */ ([]));
// `!cmd` commands sent from here (without the "!"): Claude Code writes a queued one to the
// queue without its "!", so this is how its queue entry is told apart from a prompt.
export const sentBangs = /** @type {Set<string>} */ (new Set());
// When each text (`bangKey`) was sent from here — orders queued and optimistic bubbles.
export const sendOrder = /** @type {Map<string, number>} */ (new Map());
export const showNewSession = signal(false); // repo picker for launching a new session
export const showShell = signal(false); // Shell screen: run one command on the host, read its output

/**
 * The screen on top, in App's precedence: an open session outranks every other screen, so one
 * opened over them (a notification tap, a relaunch restore) shows at once and back returns to
 * the screen beneath. App renders it and crash.js reports it.
 * @returns {import("../../types").ClientScreen}
 */
export const screenOnTop = () =>
  selectedId.value ? "session" : showShell.value ? "shell" : showNewSession.value ? "new-session" : showHistory.value ? "history" : "home";

export const launching = signal(""); // title of the session being forked, while its /fork request is in flight
// The picker's in-flight or failed launch: { path, label, error? } — the row it came from shows it.
export const pickerLaunch = signal(/** @type {{ path: string, label: string, error?: string } | null} */ (null));
// A picker launch that finished after the picker was left: { label, repo, sessionId?, error? } —
// Home offers "open" (never yanks you off another screen) or "retry".
export const launchNotice = signal(
  /** @type {{ label: string, repo: import("../../types").RepoEntry, sessionId?: string, error?: string } | null} */ (null),
);
export const restoring = signal(false); // true while a /restore request is in flight (blocks the button)
// Long-pressed message → action sheet (null = closed).
export const menuText = signal(
  /** @type {{ text: string, upCount?: number, canCode?: boolean, copyOnly?: boolean, assistant?: boolean } | null} */ (null),
);
export const sessionMenu = signal(/** @type {SessionRow | null} */ (null)); // long-pressed session ROW → session action sheet (null = closed)
export const configSheet = signal(false); // /model, /effort or the session sheet → combined model+effort picker
export const notice = signal(""); // transient toast (`notify`), e.g. Claude's model/effort confirmation line
export const loadingAuth = signal(true); // boot-time auth check + initial session load
export const attachments = signal(/** @type {import("./failed-sends.js").TrayAttachment[]} */ ([])); // staged in the composer
export const pendingImageSends = signal(/** @type {PendingImageSend[]} */ ([])); // optimistic attachment bubbles awaiting transcript catch-up (fresh: as pendingSends)
export const connected = signal(true); // SSE stream health — false: "reconnecting" where the banner shows (Shell, History, picker)
export const showAgents = signal(false); // subagent-list sheet open over the detail
// The drilled-in agent, with its siblings for prev/next.
export const openSubagent = signal(
  /** @type {{ agentId: string, description: string, agentType: string, siblings: import("../../types").SubagentSummary[] } | null} */ (
    null
  ),
);
export const subTranscript = signal(/** @type {SubTranscript | null} */ (null)); // the open subagent's conversation
// A single-file diff pushed over the detail (null = closed); `from`/`to`/`tier` name its changed-files tier.
export const diffView = signal(
  /** @type {{ path: string, orig?: string, from?: string, to?: string, tier?: import("../../types").TierKey } | null} */ (null),
);
export const filesView = signal(false); // full changed-files list pushed over the detail
// Clock driving the relative-age labels. A refetch replacing `sessions` recomputes them
// too, but on a quiet list a row would sit at "2m" for an hour. Ticking a
// signal re-renders them on their own; paused while hidden and resynced on resume.
export const tick = signal(Date.now());
// The daemon's inbox snapshot is older than 10s (or absent) — sections render from the
// last known state with a banner. Server-computed.
export const inboxStale = signal(false);
export const dictationAvailable = signal(false); // host has an OpenAI key → a tap on the composer button dictates
export const skillPins = signal(/** @type {string[]} */ ([])); // config ui.composerSkills (GET /composer, which applies the default)

// A wrapped `{sessions, inboxStale}` payload has been applied this page-life — gates the
// "inbox zero" empty state, so the saved list painted at boot never shows it.
export const inboxAware = signal(false);

// Optimistic rewind view: {keepTurns, rev} while a rewind is committed on-pane but not yet
// written to the JSONL (Claude's /rewind is an in-memory checkpoint until the next send, so
// the transcript still returns the abandoned branch). We truncate the displayed thread to
// `keepTurns` and hold it until the file's `rev` changes (the resend's append). null = off.
export const rewindFloor = signal(/** @type {{ keepTurns: number, rev: string | undefined } | null} */ (null));
// One-shot composer autofill: {text, sessionId}. Drops a rewound or stopped message back
// into the box, as Claude does; the Composer consumes and clears it. An empty `text` only
// focuses the box ("Chat about this").
// `keepDraft: true` puts the fill above text already in the box instead of replacing it.
export const composerPrefill = signal(/** @type {{ text: string, sessionId: string | null, keepDraft?: boolean } | null} */ (null));

// Reverted prompts hidden from the thread once their text went back to the composer: each
// one's record timestamp, as the bridge's `/interrupt` named it. Claude Code never deletes the turn from the JSONL — the
// revert only materializes as branch abandonment at the NEXT send, and sometimes not even
// then — so without this the thread keeps showing the very message the user is re-editing.
// The timestamp also separates an unchanged resend from the reverted prompt it replaces.
// Only a reverted prompt is ever hidden: it looks like a just-sent message, so the thread
// alone can't tell, and the next send forks past it. A turn Claude kept stays in the thread,
// as it does in the terminal.
export const hiddenInterrupts = signal(/** @type {{ sessionId: string, at: string }[]} */ ([]));
// Optimistic "Chat about this": holds the sessionId whose open question we just declined,
// so the dock flips to the composer instantly (before the deny resolves and a fresh
// transcript drops openQuestions). Cleared on reconcile (that transcript applied), on
// failure, or by the post-settle verify timer in QuestionCard. null = off.
export const clarifying = signal(/** @type {string | null} */ (null));
// Optimistic approve: the sessionId whose blocking APPROVAL card was just decided.
// Hides the card the instant the choice is tapped — before the POST round-trip and the
// transcript catch-up — mirroring `clarifying`. Cleared on reconcile (the refetched
// transcript no longer carries the card), on failure, or by a safety timeout. null = off.
export const deciding = signal(/** @type {string | null} */ (null));
// Optimistic ANSWER for a question specifically: {id, toolUseId} of the question card
// that was just tapped. Separate from `deciding` (which stays sessionId-shaped for
// approvals) because a question needs identity: the card only stays hidden while the
// SAME question is open — a different toolUseId in the payload means a new question
// arrived and its card must show. Cleared on reconcile, on failure, or by the
// post-settle verify timer in QuestionCard. null = off.
export const decidingQuestion = signal(/** @type {{ id: string | null, toolUseId: string } | null} */ (null));
// Optimistic dialog answer: {id, sig} of the dialog card just tapped. Pinned to the
// dialog's content like decidingQuestion to its toolUseId: a pick in one dialog can open
// the next at once (a /model pick → the switch confirm), whose card must show. null = off.
export const decidingDialog = signal(/** @type {{ id: string | null, sig: string } | null} */ (null));

// Whether the open thread has been confirmed current since it was opened or the app
// foregrounded — until then it may be a cached copy (the title pill says so, `ConnPill`).
export const transcriptFresh = signal(false);

export const lightbox = signal(/** @type {string | null} */ (null)); // src of the image shown full-screen, or null

// A fold toggle pins its header's screen position for the next resize: the thread's pin
// restores it and stops following, instead of throwing the reader to the end.
export const foldAnchor = { el: /** @type {HTMLElement | null} */ (null), top: 0, until: 0 };
/** @param {HTMLElement | null} el @param {number} [top] */
export function anchorFold(el, top) {
  if (!el) return;
  foldAnchor.el = el;
  foldAnchor.top = top ?? el.getBoundingClientRect().top;
  foldAnchor.until = Date.now() + 1000;
  // The reader's own scroll ends the hold at once: a live update landing inside the second
  // must not pull them back.
  const root = el.closest(".scroll");
  if (!root) return;
  const release = () => {
    if (foldAnchor.el === el) foldAnchor.el = null;
    for (const ev of ["touchstart", "wheel", "keydown"]) root.removeEventListener(ev, release);
  };
  for (const ev of ["touchstart", "wheel", "keydown"]) root.addEventListener(ev, release, { passive: true, once: true });
}
