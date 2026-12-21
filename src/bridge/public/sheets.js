// Bottom sheets: message actions, session actions, and the model/effort picker.
import { useEffect, useState } from "preact/hooks";
import { html } from "./markup.js";
import { configSheet, menuText, selectedId, sessionMenu, sessions, transcript } from "./state.js";
import { notify } from "./feedback.js";
import { activityAt, dotStyle, formatAge, listTitle, subLine } from "./session-format.js";
import { open } from "./data.js";
import {
  actionJson,
  archiveSession,
  blockSession,
  forkSession,
  rewind,
  snoozeSession,
  unarchiveSession,
  unparkSession,
} from "./actions.js";
import { copyMessage, copyText } from "./clipboard.js";

// Long-press action sheet for a user message: copy, or rewind to before it via Claude's
// /rewind picker (driven + verified server-side). Rewind is hidden while the session is
// busy (the picker only opens at the prompt).
export function ActionSheet() {
  const m = menuText.value;
  // Rewind discards the thread's tail (and, for "both", file changes) — like the session
  // sheet's Archive, it takes a second tap that swaps the sheet to an explicit confirm.
  const [confirm, setConfirm] = useState(/** @type {null | "conversation" | "both"} */ (null));
  useEffect(() => setConfirm(null), [m]);
  if (m == null) return null;
  const close = () => (menuText.value = null);
  const session = sessions.value.find((s) => s.id === selectedId.value);
  const busy = session && (session.status === "running" || session.status === "waiting");
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(/** @type {Event} */ e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheetpreview">${m.text}</div>
          ${
            confirm
              ? html`
                <div class="sheethint">
                  ${
                    confirm === "both"
                      ? "Removes everything after this message and resets code files to that point — changes made since are discarded. The message returns to the composer."
                      : "Removes everything after this message from the conversation. The message returns to the composer; code files stay as they are."
                  }
                </div>
                <button class="danger-fill" onClick=${() => rewind(confirm)}>
                  ${confirm === "both" ? "Rewind code + conversation" : "Rewind conversation"}
                </button>
                <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
              : html`
                <button class="vrow" onClick=${() => copyMessage(m.text)}>
                  <span class="vg">${vicon(VICONS.copy)}</span>Copy
                </button>
                ${
                  !m.assistant &&
                  !busy &&
                  (m.upCount ?? 0) > 0 &&
                  html`<button class="vrow danger" onClick=${() => setConfirm("conversation")}>
                  <span class="vg">${vicon(VICONS.undo)}</span>Rewind conversation to here
                </button>`
                }
                ${
                  !m.assistant &&
                  !busy &&
                  (m.upCount ?? 0) > 0 &&
                  m.canCode &&
                  html`<button class="vrow danger" onClick=${() => setConfirm("both")}>
                  <span class="vg">${vicon(VICONS.code)}</span>Rewind code + conversation
                </button>`
                }
                ${!m.assistant && !m.copyOnly && busy && html`<div class="sheethint">Rewind is available at the prompt.</div>`}
                <button class="sheetcancel" onClick=${close}>Cancel</button>`
          }
        </div>
      </div>
    </div>
  `;
}

// Long-press action sheet for a session ROW (home list). A header identifies the session
// being acted on (status dot + name + repo · subline + age), then the actions. Archive is
// destructive (kills the live Claude process), so it takes a second tap that swaps the
// sheet to an explicit confirm — no accidental kills from a fat-fingered long-press.
// Stroke icons for the sheets' glyph columns (session, message) — same feather family
// as the bell/history buttons, tinted via currentColor (the reason these aren't emoji).
const vicon = (/** @type {string} */ paths) =>
  html`<svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    dangerouslySetInnerHTML=${{ __html: paths }}
  ></svg>`;
const VICONS = {
  open: '<path d="M9 18l6-6-6-6"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  block: '<path d="M18 6L6 18M6 6l12 12"/>',
  undo: '<path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  fork: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  done: '<path d="M20 6L9 17l-5-5"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  sliders:
    '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
};

// Phone snooze presets — one-tap chips in the session sheet; the server validates the
// same list and computes the wake (hours exact, day presets at 8AM local).
/** @type {[import("../../types").WakePreset, string][]} */
const SNOOZE_PRESETS = [
  ["1h", "1h"],
  ["4h", "4h"],
  ["tomorrow", "tmrw"],
  ["3d", "3d"],
  ["7d", "7d"],
];

export function SessionSheet() {
  const s = sessionMenu.value;
  const [confirm, setConfirm] = useState(/** @type {null | "archive" | "fork" | "snooze" | "block"} */ (null)); // the open sub-state
  const [note, setNote] = useState(""); // block-note draft (block sub-state only)
  const [pendingPreset, setPendingPreset] = useState(/** @type {import("../../types").WakePreset | null} */ (null)); // snooze sub-state: the preset awaiting confirm
  // The sheet returns null when closed instead of unmounting, so `confirm` would
  // otherwise persist — reset it each time the target changes (open/close/switch).
  useEffect(() => {
    setConfirm(null);
    setNote("");
    setPendingPreset(null);
  }, [s]);
  if (s == null) return null;
  const close = () => (sessionMenu.value = null);
  const sub = subLine(s);
  // Inbox verbs show on rows the inbox knows (`inbox` tag from the payload), in both
  // views. Done rows trade the disposal verbs for Un-archive; parked rows add Unpark.
  const section = s.inbox && s.inbox.section;
  const canPark = !!s.inbox && section !== "done";
  const parked = section === "parked";
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(/** @type {Event} */ e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheethead">
            <span class="dot" style=${dotStyle(s)}></span>
            <span class="grow">
              <span class="name">${listTitle(s)}</span>
              <span class="sub">${sub ? `${s.repo} · ${sub}` : s.repo}</span>
            </span>
            <span class="age">${formatAge(activityAt(s))}</span>
          </div>
          ${
            confirm === "archive"
              ? html`
                <div class="sheethint">
                  ${
                    s.paneId
                      ? "This ends the live Claude session. Your conversation is saved — resume it from your Mac anytime."
                      : "Marks the session done. Your conversation is saved — resume it anytime."
                  }
                </div>
                <button class="danger-fill" onClick=${archiveSession}>Archive session</button>
                <button class="sheetcancel" onClick=${() => setConfirm(null)}>Keep running</button>`
              : confirm === "fork"
                ? html`
                  <div class="sheethint">
                    Forks this conversation into a new session on your Mac. The original keeps running untouched.
                  </div>
                  <button class="accent-fill" onClick=${forkSession}>Fork session</button>
                  <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
                : confirm === "snooze"
                  ? html`
                    <div class="sheethint">
                      Claude is mid-turn — snoozing ends the run and parks the session until it
                      wakes.
                    </div>
                    <button class="accent-fill" onClick=${() => pendingPreset && snoozeSession(pendingPreset)}>
                      Snooze
                      ${(SNOOZE_PRESETS.find(([p]) => p === pendingPreset) || [])[1] || pendingPreset}
                    </button>
                    <button class="sheetcancel" onClick=${() => (setConfirm(null), setPendingPreset(null))}>
                      Cancel
                    </button>`
                  : confirm === "block"
                    ? html`
                    <div class="sheethint">
                      Parks the session until you unblock it. The pane ends; the note says what it waits on.
                    </div>
                    <input
                      class="blockinput"
                      placeholder="blocked on…"
                      value=${note}
                      onInput=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLInputElement>} */ e) => setNote(e.currentTarget.value)}
                      onKeyDown=${(/** @type {KeyboardEvent} */ e) => e.key === "Enter" && blockSession(note)}
                    />
                    <button class="accent-fill" onClick=${() => blockSession(note)}>Block</button>
                    <button class="sheetcancel" onClick=${() => setConfirm(null)}>Cancel</button>`
                    : html`
                    ${
                      selectedId.value !== s.id &&
                      html`<button class="vrow" onClick=${() => (close(), open(s.id))}>
                      <span class="vg">${vicon(VICONS.open)}</span>Open
                    </button>`
                    }
                    ${
                      canPark &&
                      html`<div class="snoozerow">
                      <span class="vg" title="snooze until…">${vicon(VICONS.moon)}</span>
                      ${SNOOZE_PRESETS.map(
                        // A running session gets a confirm interposed — one tap would
                        // kill an in-flight turn (parity with the sidebar, which hides
                        // snooze on Running rows entirely).
                        ([preset, label]) =>
                          html`<button
                            key=${preset}
                            onClick=${() =>
                              s.status === "running" ? (setPendingPreset(preset), setConfirm("snooze")) : snoozeSession(preset)}
                          >
                            ${label}
                          </button>`,
                      )}
                    </div>`
                    }
                    ${
                      canPark &&
                      html`<button class="vrow" onClick=${() => setConfirm("block")}>
                      <span class="vg">${vicon(VICONS.block)}</span>Block…
                    </button>`
                    }
                    ${
                      parked &&
                      html`<button class="vrow" onClick=${unparkSession}>
                      <span class="vg">${vicon(VICONS.undo)}</span>${s.inbox?.note != null ? "Unblock" : "Unsnooze"}
                    </button>`
                    }
                    ${
                      section === "done" &&
                      html`<button class="vrow" onClick=${unarchiveSession}>
                      <span class="vg">${vicon(VICONS.undo)}</span>Un-archive
                    </button>`
                    }
                    ${
                      selectedId.value === s.id &&
                      s.paneId &&
                      html`<button class="vrow" onClick=${() => (close(), (configSheet.value = true))}>
                      <span class="vg">${vicon(VICONS.sliders)}</span>
                      <span class="grow">Model · effort</span>
                      <span class="cfgval">${configLabel(transcript.value)}</span>
                    </button>`
                    }
                    <button class="vrow" onClick=${() => setConfirm("fork")}>
                      <span class="vg">${vicon(VICONS.fork)}</span>Fork session…
                    </button>
                    <button class="vrow" onClick=${() => (close(), copyText(s.id))}>
                      <span class="vg">${vicon(VICONS.copy)}</span>Copy session ID
                    </button>
                    ${
                      section !== "done" &&
                      html`<button class="vrow danger" onClick=${() => setConfirm("archive")}>
                      <span class="vg">${vicon(VICONS.done)}</span>Archive session…
                    </button>`
                    }
                    <button class="sheetcancel" onClick=${close}>Cancel</button>`
          }
        </div>
      </div>
    </div>
  `;
}

// Combined model + effort picker (reached from /model, /effort, or the session sheet's
// current-values row). Options mirror Claude's own pickers. The current values are read from
// the pane-scraped statusline (transcript.model / .effort, arg keys); note "Default" reads as
// Opus on the statusline, so Opus is marked when Default is active. One tap applies ONE
// change and closes — the config route takes a single field per request, and Claude's own
// confirmation line is what the user reads next.
// Every option is an alias, never a versioned model id. Claude saves the arg verbatim as the
// new-session default, so a row like `claude-opus-5[1m]` pinned EVERY future session to the
// previous Opus from one tap; the aliases keep tracking the current version. Reaching an
// older version stays Claude's own picker, at the desk.
/** @type {{ key: import("../../types").ModelArg, label: string, sub: string }[]} */
const MODEL_OPTS = [
  { key: "default", label: "Default", sub: "recommended · Opus 5.5 1M" },
  { key: "opus[1m]", label: "Opus", sub: "Opus 5.5 · 1M context" },
  { key: "fable", label: "Fable", sub: "Fable 5.2" },
  { key: "sonnet", label: "Sonnet", sub: "Sonnet 5.5" },
  { key: "haiku", label: "Haiku", sub: "Haiku 5.5" },
];
/** @type {{ key: import("../../types").EffortArg, label: string }[]} */
const EFFORT_OPTS = [
  { key: "low", label: "Low" },
  { key: "medium", label: "Med" },
  { key: "high", label: "High" },
  { key: "xhigh", label: "xHigh" },
  { key: "max", label: "Max" },
  { key: "ultracode", label: "Ultra" },
];

// "Opus · High" for the session sheet row. A session left on an older Opus — whose arg key is
// its full id, not an option — reads as its version. An unparsed value (statusline not
// rendering it) shows as "—".
/** @param {import("../../types").TranscriptPayload | null} t */
function configLabel(t) {
  const m = t && t.model;
  const mo = MODEL_OPTS.find((o) => o.key === m);
  const ver = typeof m === "string" ? m.match(/^claude-opus-(\d+)(?:-(\d+))?/) : null;
  const model = mo ? mo.label : ver ? `Opus ${ver[1]}${ver[2] ? `.${ver[2]}` : ""}` : "—";
  const eo = EFFORT_OPTS.find((o) => o.key === (t && t.effort));
  return `${model} · ${eo ? eo.label : "—"}`;
}

export function ConfigSheet() {
  if (!configSheet.value) return null;
  const close = () => (configSheet.value = false);
  const t = transcript.value;
  const curModel = t && t.model;
  const curEffort = t && t.effort;
  const apply = async (/** @type {import("../../types").ConfigRequest} */ body) => {
    const sid = selectedId.value;
    close();
    if (!sid) return;
    const data = await actionJson(`/sessions/${encodeURIComponent(sid)}/config`, body);
    if (data && data.line) notify(data.line); // Claude's verbatim confirmation (states the scope)
  };
  return html`
    <div class="scrim" onClick=${close}>
      <div class="sheet" onClick=${(/** @type {Event} */ e) => e.stopPropagation()}>
        <div class="sheetgroup">
          <div class="sheethead"><span class="name">Model · Effort</span></div>
          ${MODEL_OPTS.map(
            (o) => html`<button
              key=${o.key}
              class=${"cfgopt" + (o.key === curModel ? " current" : "")}
              onClick=${() => apply({ model: o.key })}
            >
              <span class="cfglabel">${o.label}${o.sub ? html`<span class="cfgsub">${o.sub}</span>` : ""}</span>
              ${o.key === curModel ? html`<span class="cfgmark">✓</span>` : ""}
            </button>`,
          )}
          <div class="sheethint">Switching model re-reads the whole conversation on Claude's next step: slower, more tokens.</div>
          <div class="snoozerow effortrow" role="group" aria-label="Reasoning effort">
            ${EFFORT_OPTS.map(
              (o) => html`<button
                key=${o.key}
                class=${o.key === curEffort ? "current" : ""}
                onClick=${() => apply({ effort: o.key })}
              >
                ${o.label}
              </button>`,
            )}
          </div>
          <div class="sheethint">Ultra is this session only; the rest also set the new-session default.</div>
          <button class="sheetcancel" onClick=${close}>Cancel</button>
        </div>
      </div>
    </div>
  `;
}
