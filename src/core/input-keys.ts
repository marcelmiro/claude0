/** Typing into Claude's input box: each step reads the screen before and after (docs/pane-input.md). */
import {
  NOTIFICATION_ROW,
  agentListFocused,
  draftText,
  flattenStyled,
  footerFocused,
  inputBox,
  inputCursor,
  inputPending,
  isScrolled,
  macOnly,
  shellModeInput,
  stashPresent,
} from "./input-box";
import { isSubmittedText, isUsedDraft, submittedPrompts } from "./own-text";
import { KEY_GAP, capturePane, sendBracketedPaste, sendKey, sendLiteral } from "./tmux";
import type { SendResult } from "../types";

/**
 * `stash` keeps a real Mac-side draft. `discard` cuts text that is never restored: a leftover of a
 * submitted prompt (`isSubmittedText`), a draft the phone copied into the message, or a draft on
 * top of a held stash (`prepareInput`).
 */
type DraftAction = "none" | "stash" | "discard";

type SendStep =
  | { kind: "stash" } // Claude's own Ctrl+S; Claude pops it on our submit and `restashAfterSubmit` puts it back
  | { kind: "discard" }
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string }
  | { kind: "literal"; text: string }
  | { kind: "submit"; held?: boolean }; // verify-retry Enter; `held`: a stash pops into the box on submit

type MessageStep =
  | { kind: "paste"; text: string } // bracketed paste of an image path, which becomes [Image #N]
  | { kind: "literal"; text: string }
  | { kind: "enter" };

/**
 * Without the draft guard, a send types the message onto the END of a half-typed Mac draft and
 * submits BOTH as one turn. Text-only stays the single `text` step: the image
 * submit's retry is only for paste ingestion.
 */
export function buildSendPlan(text: string, imagePaths: string[], draft: DraftAction, held = false): SendStep[] {
  const body: SendStep[] =
    imagePaths.length === 0
      ? [{ kind: "text", text }]
      : composeMessageSteps(text, imagePaths).map((s): SendStep =>
          s.kind === "enter" ? (held ? { kind: "submit", held } : { kind: "submit" }) : s,
        );
  if (draft === "discard") return [{ kind: "discard" }, ...body];
  return draft === "stash" ? [{ kind: "stash" }, ...body] : body;
}

/**
 * Images go FIRST: each becomes an `[Image #N]`, then the caption with a leading space to separate
 * it from the last marker.
 */
function composeMessageSteps(text: string, imagePaths: string[]): MessageStep[] {
  const steps: MessageStep[] = imagePaths.map((p) => ({ kind: "paste", text: p }));
  if (text.trim()) steps.push({ kind: "literal", text: ` ${text}` });
  steps.push({ kind: "enter" });
  return steps;
}

/**
 * Run this before anything that types into the prompt; the order of its steps matters
 * (docs/pane-input.md § Pre-flight). `held`: a stash is held when the box submits, so the box
 * refills with it.
 */
export async function prepareInput(
  sessionId: string,
  paneId: string,
  outgoing?: string,
  usedDraft?: string,
): Promise<{ ok: true; draft: DraftAction; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  // A dialog REPLACES the input box, and every key below would land in it: a digit in the message
  // picks an option, Enter confirms.
  if (!inputBox((await capturePane(paneId)).split("\n"))) return { ok: false, reason: "no-input-box" };
  // Focus in the agent list would take every key below, `x` included.
  if (!(await releaseAgentList(paneId))) return { ok: false, reason: "agent-list-focused" };
  if (!(await clearNotificationRows(paneId))) return { ok: false, reason: "notification-clear-failed" };
  // Shell detection needs the dim "! for shell mode" hint; draft detection needs dim ghost text dropped.
  let styled = await capturePane(paneId, { escapes: true });
  // After a QUEUED `!cmd` runs, the prompt STAYS in shell mode, and a plain send typed into it
  // would execute as bash. The draft guard below can't see it: shell mode has no `❯` line.
  const shell = shellModeInput(flattenStyled(styled, false));
  if (shell) {
    // A command the phone copied with "use" and still sends is cut: a stashed copy would pop back one Enter
    // from running twice. Any other is stashed, but never over a held stash, which Ctrl+S destroys.
    if (shell.text && !macOnly(flattenStyled(styled, false), shell.text, true) && isUsedDraft(shell.text, outgoing, usedDraft)) {
      if (!(await cutShellRow(paneId))) return { ok: false, reason: "draft-clear-failed" };
    } else if (shell.text) {
      if (stashPresent(flattenStyled(styled, false))) return { ok: false, reason: "stash-occupied" };
      return { ok: true, draft: "stash", held: true };
    }
    // Backspace leaves an empty shell mode. Never type before it verifiably has.
    await sendKey(paneId, "BSpace");
    await Bun.sleep(KEY_GAP);
    styled = await capturePane(paneId, { escapes: true });
    if (shellModeInput(flattenStyled(styled, false))) return { ok: false, reason: "shell-clear-failed" };
  }
  const plain = flattenStyled(styled, false);
  const held = stashPresent(plain);
  const typed = flattenStyled(styled, true);
  if (!inputPending(typed)) {
    // A message send cuts a stash it finds rather than carrying it on (`cutHeldStash`).
    if (held && outgoing !== undefined) {
      const cut = await cutHeldStash(paneId);
      return cut.ok ? { ok: true, draft: "none", held: cut.held } : cut;
    }
    return { ok: true, draft: "none", held };
  }
  const draft = draftText(typed);
  const scrolled = isScrolled(plain.split("\n"));
  // Stashing a draft the phone copied with "use" would keep a copy of what was just sent. One
  // edited out of the message stays stashed.
  if (!scrolled && isUsedDraft(draft, outgoing, usedDraft)) {
    return { ok: true, draft: "discard", held };
  }
  const prompts = await submittedPrompts(sessionId);
  if (isSubmittedText(draft, prompts, scrolled)) return { ok: true, draft: "discard", held };
  // Ctrl+S over a held stash destroys it, so a draft on top of one is cut: a cut leaves the stash
  // intact, and C-y recovers the draft.
  if (held) {
    if (macOnly(plain, draft, false)) return { ok: false, reason: "stash-occupied" };
    return { ok: true, draft: "discard", held };
  }
  return { ok: true, draft: "stash", held: true };
}

/** Returns why the remaining steps must not run, or null. */
export async function runSendStep(paneId: string, step: SendStep): Promise<"draft-stash-failed" | "not-typed" | "no-pane" | null> {
  switch (step.kind) {
    case "stash":
      return (await stashInput(paneId)) ? null : "draft-stash-failed";
    case "discard":
      return (await killInput(paneId)) ? null : "draft-stash-failed";
    case "text":
      if (!(await sendLiteral(paneId, step.text))) return "no-pane";
      if (!(await boxTookKeys(paneId))) return "not-typed";
      return (await sendKey(paneId, "Enter")) ? null : "no-pane";
    case "paste":
      if (!(await sendBracketedPaste(paneId, step.text))) return "no-pane";
      await Bun.sleep(KEY_GAP);
      return null;
    case "literal":
      if (!(await sendLiteral(paneId, step.text))) return "no-pane";
      await Bun.sleep(KEY_GAP);
      return null;
    case "submit":
      // Claude drops an Enter while it is still ingesting a pasted image, reliably so on a session's
      // first message. With a stash held, the box refills with it on submit: the marker going away is
      // the submit taking, and a retry Enter would send the Mac's draft as a second message.
      if (!(await boxTookKeys(paneId))) return "not-typed";
      for (let i = 0; i < 4; i++) {
        // Refused on a retry, the earlier Enter may have been the one that sent it.
        if (!(await sendKey(paneId, "Enter"))) return i === 0 ? "no-pane" : null;
        await Bun.sleep(450);
        const styled = await capturePane(paneId, { escapes: true });
        if (step.held && !stashPresent(flattenStyled(styled, false))) break;
        if (!inputPending(flattenStyled(styled, true))) break;
      }
      return null;
  }
}

/**
 * Claude pops the stash back into the box within ~150ms of any submit, an enqueue mid-turn included
 * (2.1.337), so put it back with Ctrl+S. Only once the marker is gone and the box holds text:
 * Ctrl+S over a held stash would destroy it. False when a pop was seen and the re-stash failed,
 * which leaves the draft in the box.
 */
export async function restashAfterSubmit(paneId: string): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(50);
    const styled = await capturePane(paneId, { escapes: true });
    const plain = flattenStyled(styled, false);
    if (!inputBox(plain.split("\n"))) return true;
    if (stashPresent(plain)) continue;
    if (inputPending(flattenStyled(styled, true)) || shellModeInput(plain)?.text) return stashInput(paneId);
  }
  return true;
}

/**
 * Kill the pane's ENTIRE input into Claude's kill ring, from any cursor position (verified against
 * a live pane, ADR 9). Returns whether an empty input box is on screen. On false, callers must not
 * type: the message would be spliced into what is left, or typed into whatever covers the box.
 *
 * C-u kills only from the cursor to the start of its display row, then walks upward, so rows BELOW
 * the cursor survive it: walk to the last row first. That walk goes one Down at a time and must not
 * leave the input: from the last row Down selects the footer's background-task item, and a second
 * Down opens the task manager over the box. It stops on the last row when the cursor cell shows.
 * Claude hides that cell while its terminal is unfocused; then it stops when focus has left the
 * input and hands it back with Up. NEVER send Up from inside the input: at the top row it RECALLS
 * history and replaces the draft.
 *
 * Consecutive kills form ONE kill-ring chain, so a single C-y restores the whole draft, but ANY motion
 * or typing between kills resets it: all motions first, then only kills, and never a second walk. The
 * input registered Downs reliably at 60-80ms, hence 100ms; KEY_GAP is the /rewind picker's floor.
 */
export async function killInput(paneId: string): Promise<boolean> {
  const box = inputBox((await capturePane(paneId)).split("\n"));
  if (!box) return false;
  // The view keeps the cursor in it, so the last row is at most this far.
  for (let i = 1; i < box.rows + box.below; i++) {
    const cursor = inputCursor(await capturePane(paneId, { escapes: true }));
    if (cursor && cursor.row === cursor.rows - 1) break;
    await sendKey(paneId, "Down");
    await Bun.sleep(100);
    const styled = await capturePane(paneId, { escapes: true });
    if (agentListFocused(flattenStyled(styled, false)) || footerFocused(styled)) {
      if (!(await releaseAgentList(paneId))) return false;
      break;
    }
  }
  await sendKey(paneId, "C-e");
  await Bun.sleep(KEY_GAP);
  // A hard newline costs a second C-u; one on an empty box does nothing. Claude drops a burst of 90
  // whole, and took 60 (2.1.358).
  const BURST = 30;
  const bursts = Math.ceil((2 * (box.above + box.rows + box.below)) / BURST);
  for (let i = 0; i < bursts + 3 && inputPending(await captureTyped(paneId)); i++) {
    await sendKey(paneId, "C-u", BURST);
    await Bun.sleep(KEY_GAP);
  }
  const typed = await captureTyped(paneId);
  return inputBox(typed.split("\n")) !== null && !inputPending(typed);
}

/**
 * Ctrl+S takes the whole input from any cursor position, pasted images included, and Claude puts it
 * back after the next submit. One slot: a second Ctrl+S destroys the first stash (2.1.337), so
 * callers check `stashPresent` first. On an EMPTY box it pops the stash instead. Returns whether
 * the box emptied under the stash marker.
 */
async function stashInput(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-s");
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    const typed = flattenStyled(styled, true);
    const plain = flattenStyled(styled, false);
    // A shell draft's stash must also leave shell mode: the message typed next into an empty `! `
    // prompt would run as bash.
    if (inputBox(typed.split("\n")) && !inputPending(typed) && stashPresent(plain) && !shellModeInput(plain)) return true;
  }
  return false;
}

/**
 * `killInput` is blind to shell mode. C-y recovers the cut (2.1.337). True once the `!` prompt reads empty.
 */
async function cutShellRow(paneId: string): Promise<boolean> {
  await sendKey(paneId, "C-e");
  await Bun.sleep(KEY_GAP);
  await sendKey(paneId, "C-u");
  await Bun.sleep(KEY_GAP);
  return shellModeInput(flattenStyled(await capturePane(paneId, { escapes: true }), false))?.text === "";
}

/**
 * Pops a held stash (Ctrl+S) and cuts it into the kill ring, so a stash lives through one phone
 * send, not every later one; C-y at the Mac recovers it. One the cut can't take whole (`macOnly`)
 * goes back. `held`: whether a stash is still held. A failure sends nothing; the draft is in the
 * box, still stashed, or cut.
 */
async function cutHeldStash(paneId: string): Promise<{ ok: true; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  await sendKey(paneId, "C-s");
  let last: string | null = null;
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    const plain = flattenStyled(styled, false);
    if (stashPresent(plain)) continue;
    const shell = shellModeInput(plain);
    const typed = flattenStyled(styled, true);
    if (!shell?.text && !inputPending(typed)) continue;
    // Wait for two captures to agree: one taken mid-redraw could miss a placeholder on a later row
    // and cut a paste whose content C-y can't bring back.
    const text = shell ? shell.text : draftText(typed);
    if (text !== last) {
      last = text;
      continue;
    }
    if (macOnly(plain, text, !!shell)) {
      return (await stashInput(paneId)) ? { ok: true, held: true } : { ok: false, reason: "stash-cut-failed" };
    }
    if (shell) {
      if (!(await cutShellRow(paneId))) return { ok: false, reason: "stash-cut-failed" };
      // Backspace leaves the empty shell mode.
      await sendKey(paneId, "BSpace");
      await Bun.sleep(KEY_GAP);
      const after = flattenStyled(await capturePane(paneId, { escapes: true }), false);
      return shellModeInput(after) ? { ok: false, reason: "stash-cut-failed" } : { ok: true, held: false };
    }
    return (await killInput(paneId)) ? { ok: true, held: false } : { ok: false, reason: "stash-cut-failed" };
  }
  return { ok: false, reason: "stash-cut-failed" };
}

/**
 * Whether what was just typed is in the input box; checked before the Enter that submits it. A screen
 * that took the keys instead would take that Enter as its answer.
 *
 * The text and the Enter must be separate writes with a gap between them: in one burst Claude's TUI
 * reads them as a paste, and the Enter becomes a newline in the box instead of a submit.
 */
export async function boxTookKeys(paneId: string): Promise<boolean> {
  const deadline = Date.now() + 5000; // a loaded machine draws late; only a refusal waits it out
  do {
    await Bun.sleep(KEY_GAP);
    const styled = await capturePane(paneId, { escapes: true });
    if (inputPending(flattenStyled(styled, true)) || shellModeInput(flattenStyled(styled, false))?.text) return true;
  } while (Date.now() < deadline);
  return false;
}

/** The input as typed, without ghost text. */
export async function captureTyped(paneId: string): Promise<string> {
  return flattenStyled(await capturePane(paneId, { escapes: true }), true);
}

export async function captureAfter(paneId: string, ms: number): Promise<string> {
  await Bun.sleep(ms);
  return capturePane(paneId);
}

/**
 * `Up` from the list's top row, or from the footer item, returns to the input's last row with the
 * kill-ring chain intact. One Up per re-capture: an extra Up in the input recalls history. Never
 * Escape: from the list it interrupts a running turn and leaves focus where it was. Returns whether
 * focus is out.
 */
async function releaseAgentList(paneId: string): Promise<boolean> {
  const focused = async () => {
    const styled = await capturePane(paneId, { escapes: true });
    return agentListFocused(flattenStyled(styled, false)) || footerFocused(styled);
  };
  for (let i = 0; i < 20; i++) {
    if (!(await focused())) return true;
    await sendKey(paneId, "Up");
    await Bun.sleep(KEY_GAP);
  }
  return !(await focused());
}

/**
 * One `x` per re-capture, and only while a row shows: with none, `x` types into the input. On false
 * callers must not type: the row would eat the keys.
 */
async function clearNotificationRows(paneId: string): Promise<boolean> {
  let cap = flattenStyled(await capturePane(paneId, { escapes: true }), false);
  for (let i = 0; i < 4 && NOTIFICATION_ROW.test(cap); i++) {
    await sendKey(paneId, "x");
    await Bun.sleep(KEY_GAP);
    cap = flattenStyled(await capturePane(paneId, { escapes: true }), false);
  }
  return !NOTIFICATION_ROW.test(cap);
}
