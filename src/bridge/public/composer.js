import { useRef, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { newestTurnAt, sendKey } from "/sync.js";
import { withSkill } from "/message-text.js";
import { html } from "./markup.js";
import {
  attachments,
  composerPrefill,
  dictationAvailable,
  isDesk,
  lightbox,
  sends,
  selectedId,
  skillPins,
  endInView,
  takenBack,
  transcript,
} from "./state.js";
import { flashError, flashNotice } from "./feedback.js";
import { clearStatusOverlay, setStatusOverlay } from "./data.js";
import { postVerb } from "./request.js";
import { beginSend, sendInFlight, stageFiles, withoutUrls, withUrls } from "./failed-sends.js";
import { useDictation } from "./dictation-take.js";
import { useSlashMenu } from "./slash-menu.js";
import { AnswerSwipe } from "./quick-answer.js";
import { dashToBullet, returnInList } from "./lists.js";
import { deliver, lastSends } from "./deliver.js";
import { above, readDrafts, saveDraft } from "./drafts.js";
import { prepareAttachment } from "./prepare-attachment.js";
import { sessionTitle } from "./send-failures.js";
import { liveComposer } from "./dictation.js";
import { CB_ICONS, ComposerButton } from "./composer-button.js";
import { TakeRow } from "./take-row.js";

/**
 * @typedef {{ el: () => HTMLTextAreaElement | null, bash: () => boolean, changed: () => void }} ComposerBox
 *   the text field, for the parts that write to it; `changed` after every write to its value, which fires no input event
 */

const OPENING_MS = 150; // the page is still sliding in: what shows by then came with it

// Stays usable while Claude runs, since Claude queues the input. Not mounted under a pending question,
// approval or dialog: a draft then shows in PendingComposer, and without one there is no box.
/**
 * @param {{ disabled: boolean, status: import("../../types").SessionRow["status"] | undefined, retry: import("./send-failures.js").RetryRef,
 *   usualAnswer: string, away: boolean }} props `usualAnswer`: what a swipe may send now, or "". `away`: parked or archived, so a message restores it
 */
export function Composer({ disabled, status, away, retry, usualAnswer }) {
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  // The Return-twice submit runs a `send` bound when the textarea was last replaced, so `send` reads
  // the status through this ref.
  const statusNow = useRef(status);
  statusNow.current = status;
  const enterArmed = useRef(false); // a second plain Enter submits
  const enterShift = useRef(false); // e.shiftKey of the latest Enter keydown
  const shiftRun = useRef(false); // inside a Shift+Enter run: Enter never submits until another key is typed
  const nextItem = useRef({ text: "", from: 0, at: 0 }); // the list item Return last began: the box's text then, and where its line starts and ends
  const enterBoundTo = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const pasteWasEmpty = useRef(false); // stamped before the paste lands
  const [hasText, setHasText] = useState(false);
  // Bash mode: a leading "!" leaves the text for a glyph in the field. `bashRef` mirrors the state for
  // the native listeners.
  const [, forceRender] = useState(0);
  const rerender = () => forceRender((n) => (n + 1) & 0xffff);
  const [bashMode, setBashMode] = useState(false);
  const bashRef = useRef(false);
  const fadeText = useRef(false);
  const sid = selectedId.value;
  const fresh = () => statusNow.current !== "running" && statusNow.current !== "waiting";
  // The row is filed before its status says Claude is gone, and a message can be sent in between.
  const awayNow = useRef(away);
  awayNow.current = away;
  const restore = () => awayNow.current || statusNow.current === "archived";
  /** @type {ComposerBox} */
  const box = {
    el: () => ref.current,
    bash: () => bashRef.current,
    changed() {
      grow();
      syncHasText();
    },
  };
  const slash = useSlashMenu(sid, box);
  const dictation = useDictation(box);
  function grow() {
    const el = ref.current;
    if (!el) return;
    // It is measured from one line up. Its row keeps its height meanwhile: the conversation over it would grow,
    // lose its place at the end and stay off it.
    const row = el.closest(".composer");
    if (row instanceof HTMLElement) row.style.minHeight = `${row.offsetHeight}px`;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`; // CSS caps it
    if (row instanceof HTMLElement) row.style.minHeight = "";
    el.classList.toggle("fits", el.scrollHeight <= el.clientHeight + 1);
  }
  // Call this after EVERY change to el.value: assigning it fires no input event, and this also saves
  // the draft.
  function syncHasText() {
    const el = ref.current;
    setHasText(!!(el && el.value.trim()));
    if (el) saveDraft(selectedId.value, boxText());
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
  // The overlay covers every incoming payload, so a snapshot computed before the interrupt can't bring
  // Stop back. `postVerb`, not action(), which would refetch at once: the real "ready" arrives ~1.5-3s
  // later.
  async function onStop() {
    const id = selectedId.value;
    if (!id || statusNow.current !== "running") return;
    // A queued message is about to run instead. Our copy of the queue lags, so the bridge's answer
    // below has the last word.
    const queued = (transcript.value?.queuedPending?.length ?? 0) > 0;
    if (!queued) setStatusOverlay(id, "ready");
    const last = lastSends.get(id);
    // Now, not once the bridge has answered: iOS raises the keyboard only for a focus inside the gesture.
    if (last && ref.current) ref.current.focus({ preventScroll: true });
    const reply = await postVerb(id, "interrupt", {});
    if (!reply.ok) {
      flashError(`Couldn’t stop: ${reply.reason}`);
      clearStatusOverlay(id);
      return;
    }
    const { stopped } = reply;
    if (stopped.outcome === "queued") return clearStatusOverlay(id);
    if (queued) setStatusOverlay(id, "ready");
    // A prompt someone typed at the Mac goes back into the Mac's box and stays there.
    if (stopped.outcome !== "reverted" || !last || sendKey(stopped.text) !== sendKey(last.text)) return;
    takenBack.value = { sessionId: id, at: stopped.at };
    sends.value = sends.value.filter((p) => p.sid !== id || p.text !== last.text);
    if (selectedId.value === id) {
      composerPrefill.value = { text: last.text, sessionId: id, keepDraft: true };
      flashNotice("interrupted — message returned to the input box");
    } else saveDraft(id, above(last.text, readDrafts()[id]?.text));
    // Clear the copy in the Mac pane's input box: left there, it makes Claude keep every later turn
    // stopped this early, and the next send takes it for a draft. Recoverable at the Mac with C-y.
    void postVerb(id, "clear-input", { at: stopped.at });
  }
  /** @param {InputEvent} [e] */
  async function onInput(e) {
    const typed = ref.current;
    const dash =
      typed && !bashRef.current && e?.inputType === "insertText" && e.data === " " ? dashToBullet(typed.value, typed.selectionStart) : -1;
    if (dash >= 0) typed?.setRangeText("•", dash, dash + 1, "preserve");
    grow();
    syncHasText();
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
  /** As if "/" were typed at the front: the letters that follow narrow the list. */
  function allSkills() {
    const el = ref.current;
    if (!el) return;
    setComposerText(withSkill(el.value, "/").trimEnd());
    el.focus({ preventScroll: true }); // before any await: iOS raises the keyboard only inside the gesture
    el.setSelectionRange(1, 1);
    el.scrollTop = 0;
    void slash.match(el);
  }
  function clearDraft() {
    const el = ref.current;
    if (!el) return;
    const saved = {
      text: bashRef.current ? "!" + el.value : el.value,
      items: attachments.value,
      dictated: dictation.takes.current,
    };
    let undone = false;
    attachments.value = [];
    dictation.takes.current = [];
    slash.close();
    setComposerText("");
    if (usualAnswer) el.blur(); // the answer is on offer only without the cursor
    flashNotice("Cleared", () => {
      undone = true;
      if (selectedId.value !== sid) return;
      attachments.value = [...saved.items, ...attachments.value];
      dictation.takes.current = saved.dictated;
      setComposerText(saved.text);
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
    if (el.value === nextItem.current.text) el.value = el.value.slice(0, nextItem.current.from) + el.value.slice(nextItem.current.at);
    const text = bashRef.current ? "!" + el.value.trim() : el.value;
    const items = attachments.value;
    if ((bashRef.current ? !el.value.trim() : !text.trim()) && items.length === 0) return;
    const sid = selectedId.value;
    if (!sid) return;
    const dictated = dictation.takes.current;
    const after = newestTurnAt(transcript.value?.turns);
    const message = { id: crypto.randomUUID(), sid, title: sessionTitle(sid), text, items: withoutUrls(items), dictated, after };
    if (!beginSend(message, selectedId.value)) return;
    attachments.value = [];
    for (const item of items) URL.revokeObjectURL(item.url);
    dictation.takes.current = [];
    el.value = "";
    grow();
    syncHasText();
    slash.close(); // a programmatic clear fires no input event
    if (!isDesk) el.blur(); // closes the soft keyboard
    if (bashRef.current) exitBash({ focus: isDesk });
    void deliver(message, { fresh: fresh(), restore: restore(), after });
  }
  useLayoutEffect(() => {
    retry.current = (message) => {
      if (!disabled && sid === selectedId.value && beginSend(message, sid)) void deliver(message, { fresh: fresh(), restore: restore() });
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
  // Its width changes without a word typed: a dictation's row goes, the iPad's list opens, the phone turns. The text
  // then wraps to other lines, and a box still marked `fits` would take no finger to scroll it.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.clientWidth;
    const resized = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      grow();
    });
    resized.observe(el);
    return () => resized.disconnect();
  }, [ref.current]);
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
    const writeAt = (/** @type {string} */ text, /** @type {number} */ from, /** @type {number} */ to) => {
      el.setRangeText(text, from, to, "end");
      box.changed();
      if (el.selectionStart === el.value.length) el.scrollTop = el.scrollHeight;
    };
    const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
      if (slash.onKeyDown(e)) return;
      if (e.key === "Enter" && isDesk && !e.shiftKey && !e.isComposing && !el.closest(".composerwrap")?.querySelector(".slash-menu")) {
        e.preventDefault();
        if (el.value.trim() === "" && !attachments.value.length) return;
        if (sendInFlight(selectedId.value)) return flashNotice("Still sending the previous message");
        return send();
      }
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
      const caret = el.selectionStart;
      const begun = nextItem.current;
      // One Backspace takes back the whole number, and its line with it.
      if (e.inputType === "deleteContentBackward" && el.value === begun.text && caret === begun.at && el.selectionEnd === caret) {
        e.preventDefault();
        writeAt("", begun.from + 1, caret);
      }
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") {
        shiftRun.current = false;
        enterArmed.current = false;
        return;
      }
      const shift = enterShift.current || shiftRun.current;
      if (shift) shiftRun.current = true;
      // On a real keyboard a new line is Shift's: Return alone sends, or is about to.
      const alone = !shift && document.documentElement.classList.contains("keys");
      const item = alone || bashRef.current || caret !== el.selectionEnd ? null : returnInList(el.value, caret);
      if (item) {
        e.preventDefault();
        writeAt(item.text, item.from, caret);
        nextItem.current = item.text ? { text: el.value, from: item.from, at: el.selectionStart } : { text: "", from: 0, at: 0 };
        enterArmed.current = !item.text && !shift; // the list is over: Return again sends, as after any line
      } else if (shift) {
        enterArmed.current = false;
      } else if (enterArmed.current && el.value.trim() !== "") {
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
    enterArmed.current = false; // else one Enter in the next session would send its draft
    shiftRun.current = false;
  }, [sid]);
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
      el.focus({ preventScroll: true });
      if (!p.text) el.setSelectionRange(el.value.length, el.value.length);
    }
    composerPrefill.value = null;
  }, [composerPrefill.value]);
  // Only at the thread's end, with the question it answers on screen: many of these approve a merge.
  // Known by the newest turn, so a reply landing mid-swipe cancels it.
  // With the cursor in the box it steps aside: the box must look ready to type in, and the cursor can cost the
  // swipe its moves. With a keyboard a hint of it stays, for Tab.
  // Kept current by focusin and focusout: as the iPad's hide key closes the keyboard, `blur` comes while
  // the box is still the active element, and never again.
  const typing = !!ref.current && document.activeElement === ref.current;
  const boxInUse = hasText || bashMode || attachments.value.length > 0 || dictation.face !== "idle";
  const offer = `${sid} ${newestTurnAt(transcript.value?.turns)}`;
  const usable = !disabled && !boxInUse && !sendInFlight(sid) ? usualAnswer : "";
  const onOffer = endInView.value === offer ? usable : "";
  const offered = typing ? "" : onOffer; // what no longer is slides out, unless something takes its place
  function sendOffered() {
    const el = ref.current;
    if (!el || el.value.trim()) return;
    el.value = offered;
    send();
  }
  /** Tab writes it in the box, to send with Enter or to change first. */
  function fillOffered() {
    if (!onOffer) return false;
    setComposerText(onOffer);
    ref.current?.focus({ preventScroll: true });
    ref.current?.setSelectionRange(onOffer.length, onOffer.length);
    return true;
  }
  const byKey = useRef({ tap: dictateTap, fill: fillOffered });
  byKey.current = { tap: dictateTap, fill: fillOffered };
  useEffect(() => {
    liveComposer.tap = () => dictationAvailable.value && byKey.current.tap();
    liveComposer.recording = dictation.recording;
    liveComposer.fill = () => byKey.current.fill();
    return () => void (liveComposer.tap = liveComposer.recording = liveComposer.fill = null);
  }, []);
  const [answerReady, setAnswerReady] = useState(false); // the swipe has gone far enough
  const settled = useRef(/** @type {string | null} */ (null)); // the session whose page is as good as in place
  useEffect(() => {
    const t = setTimeout(() => (settled.current = sid), OPENING_MS);
    return () => clearTimeout(t);
  }, [sid]);
  const taking = dictation.face === "rec" || dictation.face === "busy";
  const drafted = hasText || attachments.value.length > 0;
  return html`
    <div class="composerwrap">
      ${slash.view()}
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
      <div class=${`composer${taking ? " taking" : ""}${taking && hasText ? " over" : ""}`}>
        <!-- The padding is the wrapper's, not the textarea's: a tap there still opens the field. -->
        <div class=${`field${bashMode ? " bashfield" : ""}${offered ? " offering" : ""}`} onClick=${(/** @type {Event} */ e) => e.target === e.currentTarget && ref.current?.focus({ preventScroll: true })}>
          ${bashMode && html`<span class="bangglyph" onClick=${() => exitBash()} aria-label="Leave bash mode">!</span>`}
          <textarea
            ref=${ref}
            rows="1"
            aria-label="Message"
            placeholder=${bashMode ? "command…" : away ? "Message to restore…" : "Message…"}
            autocapitalize="none"
            disabled=${disabled}
            onFocusIn=${rerender}
            onFocusOut=${rerender}
            onInput=${onInput}
            onPaste=${bashMode ? undefined : onPaste}
          ></textarea>
          ${
            usable &&
            html`<${AnswerSwipe}
              key=${offer}
              text=${usable}
              on=${!!offered}
              hint=${typing && !!onOffer}
              opening=${settled.current !== sid}
              onSend=${sendOffered}
              onType=${() => ref.current?.focus({ preventScroll: true })}
              onReady=${setAnswerReady}
            />`
          }
        </div>
        ${taking && html`<${TakeRow} live=${dictation.face === "rec"} seconds=${dictation.seconds} onDrop=${dictation.drop} />`}
        <${ComposerButton}
          face=${dictation.face}
          cleaning=${dictation.cleaning}
          drafted=${drafted}
          sending=${sendInFlight(sid)}
          answerReady=${answerReady}
          canDictate=${dictationAvailable.value}
          disabled=${disabled}
          canClear=${drafted || bashMode}
          canStop=${status === "running" && !disabled}
          pins=${skillPins.value}
          onSend=${() => (sendInFlight(sid) ? flashNotice("Still sending the previous message") : send())}
          onDictate=${dictateTap}
          onStop=${onStop}
          onClear=${clearDraft}
          onSkill=${insertSkill}
          onAllSkills=${allSkills}
          onFiles=${onFiles}
        />
      </div>
    </div>
  `;
}

// The live editor stays unmounted while Claude waits, so no keyboard, paste, send or dictation handler
// can bypass the question, approval or dialog.
const PENDING = {
  question: ["Question pending", "Answer the question, or choose to answer in your own words."],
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
    <div class="composerwrap"><div class="composer paused">
      <div class="field" role="textbox" aria-label="Message" aria-disabled="true" aria-description=${reason}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
          <rect x="5" y="10.3" width="14" height="10.6" rx="2.6" />
          <path d="M8 10V7a4 4 0 1 1 8 0v3" />
        </svg>
        <span class=${draft ? "saved" : "hint"}>${draft || hint}</span>
      </div>
      <div class="cbwrap">
        <button class="cbtn" aria-label=${mic ? "Dictate" : "Composer actions"} disabled>${mic ? CB_ICONS.mic : "＋"}</button>
      </div>
    </div></div>
  `;
}
