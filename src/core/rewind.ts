/**
 * Claude has no rewind-by-message API, so this drives its /rewind picker by keys, reads the screen
 * at each step and aborts (Esc) on any mismatch. Calibrated on claude 2.1.x: stage 1 lists the
 * prompts oldest to newest with the cursor on "(current)"; stage 2 is a numbered menu whose
 * "Restore code …" options appear only when that checkpoint changed files.
 */
import { norm } from "./dialogs";
import { stashPresent } from "./input-box";
import { boxTookKeys, captureAfter, killInput, prepareInput } from "./input-keys";
import { resolveSessionPane } from "./pane-session";
import { KEY_GAP, capturePane, sendKey, sendLiteral } from "./tmux";
import type { SendResult } from "../types";

const PICKER_DONE = /enter to continue/i; // capitalized before 2.1.358
const PICKER_HEAD = "Restore the code and/or conversation";

export function pickerCursorText(screen: string): string | null {
  const start = screen.indexOf(PICKER_HEAD);
  if (start === -1) return null;
  for (const line of screen.slice(start).split("\n")) {
    const m = line.match(/^\s*❯\s+(.+?)\s*$/);
    if (m && !PICKER_DONE.test(line)) return norm(m[1]!);
  }
  return null;
}

/** The picker truncates a long prompt with …, so a prefix counts. */
export function cursorMatches(cursorText: string, expected: string): boolean {
  const c = cursorText
    .replace(/[…]+$/, "")
    .replace(/\.\.\.$/, "")
    .trim();
  if (c.length < 3) return false;
  return norm(expected).startsWith(c.slice(0, Math.min(c.length, 40)));
}

export function parseModeMenu(screen: string): Array<{ num: number; label: string }> {
  const out: Array<{ num: number; label: string }> = [];
  for (const line of screen.split("\n")) {
    const m = line.match(/^\s*❯?\s*(\d+)\.\s+(.+?)\s*$/);
    if (m) out.push({ num: Number(m[1]), label: norm(m[2]!) });
  }
  return out;
}

/** -1 when the menu doesn't offer the mode. */
export function modeDowns(menu: Array<{ num: number; label: string }>, mode: "conversation" | "both"): number {
  const want = mode === "both" ? "Restore code and conversation" : "Restore conversation";
  const exact = menu.find((o) => o.label === want);
  if (exact) return exact.num - 1;
  // No code changed: "Restore conversation" does the same.
  if (mode === "both") {
    const conv = menu.find((o) => o.label === "Restore conversation");
    if (conv) return conv.num - 1;
  }
  return -1;
}

/**
 * Rewinds to the point BEFORE a user message: `upCount` Ups from "(current)" reach it, and
 * `expectedText` is checked against the cursor before committing. `mode` "both" also restores
 * files, which is destructive.
 */
export async function rewindSession(
  sessionId: string,
  upCount: number,
  expectedText: string,
  mode: "conversation" | "both",
): Promise<SendResult> {
  if (!Number.isInteger(upCount) || upCount < 1 || upCount > 500) {
    return { ok: false, reason: "rewind-unavailable" };
  }
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  // `/rewind` typed onto leftover text submits `<text>/rewind` as a message. A real draft has
  // nowhere to go: the rewind puts the rewound prompt into the input.
  const input = await prepareInput(sessionId, paneId);
  if (!input.ok) return input;
  if (input.draft === "stash") return { ok: false, reason: "draft-present" };
  // A completed rewind loses Claude's stash.
  if (stashPresent(await capturePane(paneId))) return { ok: false, reason: "stash-occupied" };
  if (input.draft === "discard" && !(await killInput(paneId))) return { ok: false, reason: "draft-clear-failed" };
  return rewindByPane(paneId, upCount, expectedText, mode);
}

/** Expects an empty prompt. */
async function rewindByPane(paneId: string, upCount: number, expectedText: string, mode: "conversation" | "both"): Promise<SendResult> {
  if (!(await sendLiteral(paneId, "/rewind"))) return { ok: false, reason: "no-pane" };
  if (!(await boxTookKeys(paneId))) return { ok: false, reason: "not-typed" };
  await sendKey(paneId, "Enter");

  let screen = "";
  for (let i = 0; i < 16; i++) {
    screen = await captureAfter(paneId, 200);
    if (PICKER_DONE.test(screen) && screen.includes(PICKER_HEAD)) break;
  }
  if (!PICKER_DONE.test(screen)) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-unavailable" };
  }

  for (let n = 0; n < upCount; n++) {
    await sendKey(paneId, "Up");
    await Bun.sleep(KEY_GAP);
  }
  screen = await capturePane(paneId);
  const cursor = pickerCursorText(screen);
  if (!cursor || !cursorMatches(cursor, expectedText)) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-mismatch" };
  }
  await sendKey(paneId, "Enter");

  screen = await captureAfter(paneId, 400);
  const downs = modeDowns(parseModeMenu(screen), mode);
  if (downs < 0) {
    await sendKey(paneId, "Escape");
    return { ok: false, reason: "rewind-mode" };
  }
  for (let n = 0; n < downs; n++) {
    await sendKey(paneId, "Down");
    await Bun.sleep(KEY_GAP);
  }
  if (!(await sendKey(paneId, "Enter"))) return { ok: false, reason: "no-pane" };
  await Bun.sleep(400);
  return { ok: true };
}
