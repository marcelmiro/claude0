/** Typing into Claude's input box: each step reads the screen before and after (docs/pane-input.md). */
import {
  NOTIFICATION_ROW,
  agentListFocused,
  flattenStyled,
  footerFocused,
  inputBox,
  inputCursor,
  inputPending,
  shellModeInput,
  stashPresent,
} from "./input-box";
import { KEY_GAP, capturePane, sendBracketedPaste, sendKey, sendLiteral } from "./tmux";
import type { SendResult } from "../types";

type SendStep =
  { kind: "text"; text: string } | { kind: "paste"; text: string } | { kind: "literal"; text: string } | { kind: "submit"; held?: boolean }; // verify-retry Enter; `held`: a stash pops into the box on submit

type MessageStep =
  | { kind: "paste"; text: string } // bracketed paste of an image path, which becomes [Image #N]
  | { kind: "literal"; text: string }
  | { kind: "enter" };

/** Text-only stays the single `text` step: the image submit's retry is only for paste ingestion. */
export function buildSendPlan(text: string, imagePaths: string[], held = false): SendStep[] {
  if (imagePaths.length === 0) return [{ kind: "text", text }];
  return composeMessageSteps(text, imagePaths).map((s): SendStep =>
    s.kind === "enter" ? (held ? { kind: "submit", held } : { kind: "submit" }) : s,
  );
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
 * (docs/pane-input.md § Pre-flight). It leaves an empty box: whatever is in it is cut, or the message
 * would be typed onto its end and both sent as one. `held`: Claude keeps a stash (Ctrl+S), which it
 * puts in the box on the next submit.
 */
export async function clearForInput(paneId: string): Promise<{ ok: true; held: boolean } | { ok: false; reason: SendResult["reason"] }> {
  // A dialog REPLACES the input box, and every key below would land in it: a digit in the message
  // picks an option, Enter confirms.
  if (!inputBox((await capturePane(paneId)).split("\n"))) return { ok: false, reason: "no-input-box" };
  // Focus in the agent list would take every key below, `x` included.
  if (!(await releaseAgentList(paneId))) return { ok: false, reason: "agent-list-focused" };
  if (!(await clearNotificationRows(paneId))) return { ok: false, reason: "notification-clear-failed" };
  // Shell detection needs the dim "! for shell mode" hint; draft detection needs dim ghost text dropped.
  let styled = await capturePane(paneId, { escapes: true });
  // After a QUEUED `!cmd` runs, the prompt STAYS in shell mode, and a plain send typed into it
  // would execute as bash. `inputPending` can't see it: shell mode has no `❯` line.
  if (shellModeInput(flattenStyled(styled, false))) {
    if (!(await cutShellInput(paneId))) return { ok: false, reason: "draft-clear-failed" };
    // Backspace leaves an empty shell mode. Never type before it verifiably has.
    await sendKey(paneId, "BSpace");
    await Bun.sleep(KEY_GAP);
    styled = await capturePane(paneId, { escapes: true });
    if (shellModeInput(flattenStyled(styled, false))) return { ok: false, reason: "shell-clear-failed" };
  }
  if (inputPending(flattenStyled(styled, true)) && !(await killInput(paneId))) return { ok: false, reason: "draft-clear-failed" };
  return { ok: true, held: stashPresent(flattenStyled(styled, false)) };
}

/** Returns why the remaining steps must not run, or null. */
export async function runSendStep(paneId: string, step: SendStep): Promise<"not-typed" | "no-pane" | null> {
  switch (step.kind) {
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
      // the submit taking, and a retry Enter would send the stash as a second message.
      if (!(await boxTookKeys(paneId))) return "not-typed";
      for (let i = 0; i < 8; i++) {
        // Refused on a retry, the earlier Enter may have been the one that sent it.
        if (!(await sendKey(paneId, "Enter"))) return i === 0 ? "no-pane" : null;
        await Bun.sleep(i === 7 ? 1500 : 450); // said "not sent" too soon, the last one is sent twice
        const styled = await capturePane(paneId, { escapes: true });
        if (step.held && !stashPresent(flattenStyled(styled, false))) return null;
        if (!inputPending(flattenStyled(styled, true))) return null;
      }
      return "not-typed"; // still in the box, where the next send cuts it
  }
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
 * `killInput` is blind to shell mode. True once the `!` prompt reads empty: C-u cuts the cursor's row and
 * then the ones above it, so a command with rows below the cursor stays, and nothing may be typed.
 */
async function cutShellInput(paneId: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    const plain = flattenStyled(await capturePane(paneId, { escapes: true }), false);
    if (shellModeInput(plain)?.text === "") return inputBox(plain.split("\n"))?.rows === 1;
    if (!i) await sendKey(paneId, "C-e");
    await Bun.sleep(KEY_GAP);
    await sendKey(paneId, "C-u");
    await Bun.sleep(KEY_GAP);
  }
  return false;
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
