import { useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { newestTurnAt, sendKey } from "/sync.js";
import { withSkill } from "/message-text.js";
import { html } from "./markup.js";
import {
  attachments,
  composerPrefill,
  dictationAvailable,
  hiddenInterrupts,
  lightbox,
  pendingSends,
  selectedId,
  skillPins,
  threadAtEnd,
  transcript,
} from "./state.js";
import { flashError, flashNotice } from "./feedback.js";
import { clearStatusOverlay, setStatusOverlay } from "./data.js";
import { postVerb } from "./request.js";
import { beginSend, sendInFlight, stageFiles, withoutUrls, withUrls } from "./failed-sends.js";
import { useDictation } from "./dictation-take.js";
import { useSlashMenu } from "./slash-menu.js";
import { AnswerSwipe } from "./quick-answer.js";
import { deliver, lastSends } from "./deliver.js";
import { above, readDrafts, readMacUsed, sameDraftText, saveDraft, sentMacUsed, setMacUsed } from "./drafts.js";
import { prepareAttachment } from "./prepare-attachment.js";
import { sessionTitle } from "./send-failures.js";
import { CB_ICONS, ComposerButton } from "./composer-button.js";

/**
 * @typedef {{ el: () => HTMLTextAreaElement | null, bash: () => boolean, changed: () => void }} ComposerBox
 *   the text field, for the parts that write to it; `changed` after every write to its value, which fires no input event
 */

// Stays usable while Claude runs, since Claude queues the input. A pending question, approval or
// dialog mounts PendingComposer instead.
/**
 * @param {{ disabled: boolean, status: import("../../types").SessionRow["status"] | undefined, retry: import("./send-failures.js").RetryRef,
 *   usualAnswer: string }} props `usualAnswer`: what a swipe may send now, or ""
 */
export function Composer({ disabled, status, retry, usualAnswer }) {
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  // The Return-twice submit runs a `send` bound when the textarea was last replaced, so `send` reads
  // the status through this ref.
  const statusNow = useRef(status);
  statusNow.current = status;
  const enterArmed = useRef(false); // a second plain Enter submits
  const enterShift = useRef(false); // e.shiftKey of the latest Enter keydown
  const shiftRun = useRef(false); // inside a Shift+Enter run: Enter never submits until another key is typed
  const enterBoundTo = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const pasteWasEmpty = useRef(false); // stamped before the paste lands
  const [hasText, setHasText] = useState(false);
  const [, bumpMacUsed] = useState(0);
  const macUsed = (selectedId.value && readMacUsed()[selectedId.value]) || sentMacUsed.get(selectedId.value) || "";
  const stopArmed = useRef(false);
  const disarmTimer = useRef(/** @type {number | undefined} */ (undefined));
  // Bash mode: a leading "!" leaves the text for a glyph in the field. `bashRef` mirrors the state for
  // the native listeners.
  const [bashMode, setBashMode] = useState(false);
  const bashRef = useRef(false);
  const fadeText = useRef(false);
  const [, forceRender] = useState(0);
  const rerender = () => forceRender((n) => (n + 1) & 0xffff);
  const sid = selectedId.value;
  const fresh = () => statusNow.current !== "running" && statusNow.current !== "waiting";
  /** @type {ComposerBox} */
  const box = {
    el: () => ref.current,
    bash: () => bashRef.current,
    changed() {
      grow();
      syncHasText();
    },
  };
  const slash = useSlashMenu(sid, box, insertSkill);
  const dictation = useDictation(box);
  function grow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 100) + "px"; // the CSS max-height
  }
  // Call this after EVERY change to el.value: assigning it fires no input event, and this also saves
  // the draft.
  function syncHasText() {
    const el = ref.current;
    setHasText(!!(el && el.value.trim()));
    if (el) saveDraft(selectedId.value, boxText());
  }
  /** @param {string} text */
  function markMacUsed(text) {
    sentMacUsed.delete(selectedId.value);
    setMacUsed(selectedId.value, text);
    bumpMacUsed((n) => n + 1);
  }
  // Restyles the same textarea and never swaps it: moving focus to a fresh autocorrect-off field made
  // iPadOS drop and re-raise the keyboard twice. iOS reads autocorrect only at focus, so that stays as
  // it was until the keyboard next opens (ADR 12).
  /** @param {boolean} bang @param {string} text @param {boolean} focus */
  function flipBashMode(bang, text, focus) {
    bashRef.current = bang;
    fadeText.current = true;
    setBashMode(bang);
    const el = ref.current;
    if (!el) return;
    // A pasted `! cmd` would show its space after the glyph.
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
  function boxText() {
    const text = ref.current?.value ?? "";
    return bashRef.current && text ? "!" + text : text;
  }
  // A text starting with "!" enters bash mode: that is how a bash draft is saved.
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
  // The overlay covers every incoming payload, so a snapshot computed before the interrupt can't bring
  // Stop back. `postVerb`, not action(), which would refetch at once: the real "ready" arrives ~1.5-3s
  // later.
  async function onStop() {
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
    // A queued message is about to run instead. Our copy of the queue lags, so the bridge's answer
    // below has the last word.
    const queued = (transcript.value?.queuedPending?.length ?? 0) > 0;
    if (!queued) setStatusOverlay(id, "ready");
    // iOS raises the keyboard only for a focus inside the tap gesture, and the bridge's answer comes
    // too late for that.
    const last = lastSends.get(id);
    if (last && ref.current) ref.current.focus();
    const reply = await postVerb(id, "interrupt", {});
    if (!reply.ok) {
      flashError(`✗ ${reply.reason}`);
      clearStatusOverlay(id);
      return;
    }
    const { stopped } = reply;
    if (stopped.outcome === "queued") return clearStatusOverlay(id);
    if (queued) setStatusOverlay(id, "ready");
    // A prompt someone typed at the Mac goes back into the Mac's box and stays there.
    if (stopped.outcome !== "reverted" || !last || sendKey(stopped.text) !== sendKey(last.text)) return;
    hiddenInterrupts.value = [...hiddenInterrupts.value, { sessionId: id, at: stopped.at }];
    pendingSends.value = pendingSends.value.filter((p) => p.text !== last.text);
    if (selectedId.value === id) {
      composerPrefill.value = { text: last.text, sessionId: id, keepDraft: true };
      flashNotice("interrupted — message returned to the input box");
    } else saveDraft(id, above(last.text, readDrafts()[id]?.text));
    // Clear the copy in the Mac pane's input box: left there, it makes Claude keep every later turn
    // stopped this early, and the next send takes it for a draft. Recoverable at the Mac with C-y.
    void postVerb(id, "clear-input", {});
  }
  /** @param {InputEvent} [e] */
  async function onInput(e) {
    grow();
    syncHasText();
    if (macUsed && ref.current && !ref.current.value.trim()) markMacUsed("");
    disarmStop();
    const el = ref.current;
    if (!el) return;
    // A "!" typed as the draft's first character, or pasted as the whole draft, enters bash mode;
    // anywhere else it is literal. `pasteWasEmpty` comes from beforeinput because this event's e.data
    // is null for a paste.
    if (!bashRef.current && e && e.inputType === "insertText" && e.data === "!" && el.selectionStart === 1 && el.value.startsWith("!")) {
      enterBash(el.value.slice(1));
      return slash.close();
    }
    if (!bashRef.current && e && e.inputType === "insertFromPaste" && pasteWasEmpty.current && el.value.startsWith("!")) {
      enterBash(el.value.slice(1));
      return slash.close();
    }
    if (bashRef.current) return; // a "/" here is a path
    await slash.match(el);
  }
  // A shell command takes no attachments.
  /** @param {File[]} files */
  function onFiles(files) {
    if (bashRef.current) leaveBashKeepingText();
    void addFiles(files);
  }
  // A mixed clipboard (an image copied off a web page also carries text) keeps the default text paste.
  /** @param {ClipboardEvent} e */
  function onPaste(e) {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    void addFiles(files);
  }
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
  function leaveBashKeepingText() {
    const el = ref.current;
    exitBash({ text: el ? el.value : "", focus: !!el && document.activeElement === el });
  }
  /** @param {string} name */
  function insertSkill(name) {
    const el = ref.current;
    if (!el) return;
    slash.close();
    setComposerText(withSkill(el.value, name), { focus: document.activeElement === el });
  }
  function clearDraft() {
    const el = ref.current;
    if (!el) return;
    const saved = {
      text: bashRef.current ? "!" + el.value : el.value,
      items: attachments.value,
      dictated: dictation.takes.current,
      macUsed,
    };
    let undone = false;
    attachments.value = [];
    dictation.takes.current = [];
    slash.close();
    setComposerText("");
    if (macUsed) markMacUsed("");
    // On iOS 27 a touch that starts near the cursor can arrive without its moves (it looks like WebKit bug
    // 322561), and the cursor would sit where the swipe starts.
    if (usualAnswer) el.blur();
    flashNotice("Cleared", () => {
      undone = true;
      if (selectedId.value !== sid) return;
      attachments.value = [...saved.items, ...attachments.value];
      dictation.takes.current = saved.dictated;
      setComposerText(saved.text);
      if (saved.macUsed) markMacUsed(saved.macUsed);
    });
    setTimeout(() => !undone && saved.items.forEach((a) => URL.revokeObjectURL(a.url)), 5500);
  }
  // Spoken prose in bash mode would run as a shell command.
  function dictateTap() {
    if (bashRef.current && dictation.idle()) leaveBashKeepingText();
    dictation.tap();
  }
  /** @param {string} url */
  function removeAttachment(url) {
    attachments.value = attachments.value.filter((a) => a.url !== url);
    URL.revokeObjectURL(url);
  }
  function send() {
    const el = ref.current;
    if (!el) return;
    // Trimmed so the optimistic bubble matches the transcript's trimmed command.
    const text = bashRef.current ? "!" + el.value.trim() : el.value;
    const items = attachments.value;
    if ((bashRef.current ? !el.value.trim() : !text.trim()) && items.length === 0) return;
    const sid = selectedId.value;
    if (!sid) return;
    // From storage, not `macUsed`: the Return-twice submit runs a `send` from an older render.
    const usedDraft = readMacUsed()[sid];
    const dictated = dictation.takes.current;
    const after = newestTurnAt(transcript.value?.turns);
    const message = { id: crypto.randomUUID(), sid, title: sessionTitle(sid), text, items: withoutUrls(items), usedDraft, dictated, after };
    if (!beginSend(message, selectedId.value)) return;
    if (usedDraft) {
      sentMacUsed.set(sid, usedDraft);
      setMacUsed(sid, "");
    }
    attachments.value = [];
    for (const item of items) URL.revokeObjectURL(item.url);
    dictation.takes.current = [];
    el.value = "";
    grow();
    syncHasText();
    slash.close(); // a programmatic clear fires no input event
    el.blur(); // closes the soft keyboard
    if (bashRef.current) exitBash({ focus: false });
    void deliver(message, { fresh: fresh(), after });
  }
  useLayoutEffect(() => {
    retry.current = (message) => {
      if (!disabled && sid === selectedId.value && beginSend(message, sid)) void deliver(message, { fresh: fresh() });
    };
    return () => (retry.current = null);
  }, [sid, disabled]);
  // Not Preact props: Preact writes these as DOM properties, where clearing one turns
  // spellcheck/autocorrect off instead of back to the default. Every render, because the textarea can
  // be replaced.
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
  // Re-measure: the flip's own grow() saw the outgoing font. The fade hides the font and size jump.
  useLayoutEffect(() => {
    grow();
    if (!fadeText.current) return;
    fadeText.current = false;
    ref.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
  }, [bashMode]);
  // Native `beforeinput` (insertLineBreak/insertParagraph) is the reliable Return signal across iOS
  // soft and hardware keyboards.
  //
  // Shift comes from the Enter keydown's e.shiftKey. That needs autocapitalize="none", or iOS sets it
  // on the Enter right after a newline. iOS also drops a held Shift after the first Enter, so a
  // Shift+Enter starts a "shift run" in which every Enter is a newline until another key is typed.
  //
  // Bound to whichever textarea is current, not once: an in-place session switch can rebuild the whole
  // `.composer` row.
  useEffect(() => {
    const el = ref.current;
    if (!el || el === enterBoundTo.current) return;
    enterBoundTo.current = el;
    enterArmed.current = false;
    shiftRun.current = false;
    const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
      if (slash.onKeyDown(e)) return;
      if (e.key === "Enter") enterShift.current = e.shiftKey;
      if (bashRef.current && e.key === "Backspace" && el.value === "") {
        e.preventDefault();
        exitBash();
      }
    };
    const onBeforeInput = (/** @type {InputEvent} */ e) => {
      if (e.inputType === "insertFromPaste") pasteWasEmpty.current = el.value === "";
      if ((e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") && slash.pick()) {
        e.preventDefault();
        enterArmed.current = false;
        shiftRun.current = false;
        return;
      }
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") {
        shiftRun.current = false;
        enterArmed.current = false;
        return;
      }
      if (enterShift.current || shiftRun.current) {
        shiftRun.current = true;
        enterArmed.current = false;
        return;
      }
      if (enterArmed.current && el.value.trim() !== "") {
        enterArmed.current = false;
        e.preventDefault();
        if (sendInFlight(selectedId.value)) return flashNotice("Still sending the previous message");
        el.value = el.value.replace(/\n$/, ""); // the newline the first Enter added
        send();
      } else {
        enterArmed.current = true;
      }
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("beforeinput", onBeforeInput);
  }); // no cleanup: a discarded node takes its listeners with it
  useEffect(() => {
    slash.close();
    disarmStop();
    enterArmed.current = false; // else one Enter in the next session would send its draft
    shiftRun.current = false;
  }, [sid]);
  useEffect(() => {
    // A stale arm would make the next turn's first Stop tap fire.
    if (status !== "running") disarmStop();
  }, [status]);
  useEffect(() => () => clearTimeout(disarmTimer.current), []);
  // On an in-place switch the outgoing text is already saved under its own session, so replace the box
  // wholesale: leftover text would be saved as the new session's draft. The prefill effect below must
  // run after this one, since its text goes over or above the draft.
  useLayoutEffect(() => {
    const d = sid ? readDrafts()[sid] : undefined;
    setComposerText(d ? d.text : "");
    dictation.takes.current = [];
  }, [sid]);
  // A layout effect, so the focus happens in the same render as the tap: iOS raises the keyboard only
  // inside the gesture. The sessionId check keeps a stale prefill out of another session's composer.
  useLayoutEffect(() => {
    const p = composerPrefill.value;
    if (!p || p.sessionId !== sid) return;
    const el = ref.current;
    if (el) {
      // An empty prefill ("Chat about this") only focuses the box: writing it would wipe the draft.
      // keepDraft: a new message may have been started before a stopped one came back.
      if (p.text) setComposerText(p.keepDraft ? above(p.text, boxText()) : p.text, { focus: true });
      el.focus();
      if (!p.text) el.setSelectionRange(el.value.length, el.value.length);
    }
    composerPrefill.value = null;
  }, [composerPrefill.value]);
  const macDraft = transcript.value && transcript.value.macDraft;
  // The used marker lasts until the Mac box shows a different draft. No draft at all ends it only once
  // a send carried it: before that, a dialog over the box or a failed capture reads as none for a
  // refresh.
  const macText = macDraft && macDraft.text;
  useEffect(() => {
    if (!macUsed) return;
    const sid = selectedId.value;
    if (macText ? sameDraftText(macText, macUsed) : sentMacUsed.get(sid) !== macUsed) return;
    markMacUsed("");
  }, [macText, macUsed]);
  function useMacDraft() {
    if (!macDraft) return;
    setComposerText(above((macDraft.shell ? "!" : "") + macDraft.text, boxText()), { focus: true });
    markMacUsed(macDraft.text);
    if (ref.current) ref.current.focus();
  }
  // Only at the thread's end, where the question it answers is on screen: many of these approve a merge.
  // Keyed by the newest turn, so a reply landing mid-swipe cancels it.
  const boxInUse = hasText || bashMode || attachments.value.length > 0 || !!macDraft || dictation.face !== "idle";
  const offered = threadAtEnd.value && !disabled && !boxInUse && !sendInFlight(sid) ? usualAnswer : "";
  function sendOffered() {
    const el = ref.current;
    if (!el || el.value.trim()) return;
    el.value = offered;
    send();
  }
  function typeInstead() {
    const el = ref.current;
    if (!el) return;
    // Focused with the keyboard put away (iPad's hide key), focus() alone would not bring it back.
    if (document.activeElement === el && !document.documentElement.classList.contains("kb")) el.blur();
    el.focus();
  }
  return html`
    <div class="composerwrap">
      ${slash.view()}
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
                <img src=${a.url} alt="" onClick=${() => (lightbox.value = { src: a.url })} />
                <button class="thumbx" onClick=${() => removeAttachment(a.url)} aria-label="Remove">×</button>
              </div>`,
        )}
      </div>`
      }
      <div class="composer">
        <${ComposerButton}
          face=${dictation.face}
          cleaning=${dictation.cleaning}
          recLabel=${dictation.seconds == null ? "" : `${dictation.seconds}s`}
          canDictate=${dictationAvailable.value}
          disabled=${disabled}
          canClear=${hasText || attachments.value.length > 0 || bashMode}
          pins=${skillPins.value}
          onDictate=${dictateTap}
          onClear=${clearDraft}
          onSkill=${insertSkill}
          onAllSkills=${slash.openAll}
          onFiles=${onFiles}
        />
        <!-- The pill's padding is the wrapper's, not the textarea's: a tap there still opens the field. -->
        <div class=${`field${bashMode ? " bashfield" : ""}${offered ? " offering" : ""}`} onClick=${(/** @type {Event} */ e) => e.target === e.currentTarget && ref.current?.focus()}>
          ${bashMode && html`<span class="bangglyph" onClick=${() => exitBash()} aria-label="Leave bash mode">!</span>`}
          <textarea
            ref=${ref}
            rows="1"
            aria-label="Message"
            placeholder=${bashMode ? "command…" : offered || "Message…"}
            autocapitalize="none"
            disabled=${disabled}
            onInput=${onInput}
            onPaste=${bashMode ? undefined : onPaste}
          ></textarea>
          ${offered && html`<${AnswerSwipe} key=${newestTurnAt(transcript.value?.turns)} text=${offered} onSend=${sendOffered} onType=${typeInstead} />`}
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
            : html`<button class="send" disabled=${disabled || sendInFlight(sid) || !!offered} onClick=${send} aria-label="Send">↑</button>`
        }
      </div>
    </div>
  `;
}

// The live editor stays unmounted while Claude waits, so no keyboard, paste, send or dictation handler
// can bypass the question, approval or dialog.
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

// "use" shows unless the bridge says a copy can't stand in for the draft (`macOnly`), or the merge
// would mix prose with a shell command: then it waits for an empty composer. A stash alone gets a
// notice, since the next send cuts it and its text isn't on screen.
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
