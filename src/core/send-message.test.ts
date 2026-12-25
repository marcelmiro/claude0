import { expect, test } from "bun:test";
import { interruptSession } from "./interrupt";
import { clearPaneInput, isOutgoingEcho, parseMacDraft, sendMessage } from "./send-message";
import { box, screen, viewport } from "../../test/helpers/claude-screen";
import { fixture } from "../../test/helpers/fixture";
import type { MacDraft } from "../types";

test("a session with no Claude running takes no keys", async () => {
  for (const act of [(id: string) => sendMessage(id, "hi"), interruptSession, clearPaneInput])
    expect(await act("ghost-session")).toEqual({ ok: false, reason: "no-pane" });
});

const TOP = fixture("viewport/input-cursor-top.txt");

const DIM_HINT = "  \x1b[2m! for shell mode\x1b[0m";

const draft = (text: string, more: Partial<MacDraft> = {}): MacDraft => ({ text, stashed: false, shell: false, macOnly: false, ...more });

test.each<[string, string, MacDraft | null]>([
  ["typed text", TOP, draft("row one text\nrow two text\nrow three text")],
  ["a stash", fixture("viewport/stash-marker.txt"), draft("", { stashed: true })],
  [
    "text over a stash",
    fixture("viewport/stash-marker-draft.txt").replace("❯\u00a0\x1b[7m", "❯\u00a0typed at the Mac\x1b[7m"),
    draft("typed at the Mac", { stashed: true }),
  ],
  ["none under a ghost", box("❯ \x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m"), null],
  ["none under a dialog, whose echoed prompt isn't one", viewport("model-switch-dialog"), null],
  // The capture lacks what a placeholder stands for.
  ["a paste is the Mac's only", box("❯ see [Pasted text #1 +48 lines]"), draft("see [Pasted text #1 +48 lines]", { macOnly: true })],
  ["an image is the Mac's only", box("❯ see [Image #2] why"), draft("see [Image #2] why", { macOnly: true })],
  ["a shell command", screen(box("! git push"), DIM_HINT), draft("git push", { shell: true })],
  ["a shell command behind a dim `!`", screen(box("\x1b[2m!\x1b[0m git push"), DIM_HINT), draft("git push", { shell: true })],
  // It reads as its `!` row alone: a copy would run it truncated.
  [
    "a wrapped shell command is the Mac's only",
    screen(box("! rm -rf /tmp/some/long", "/path"), DIM_HINT),
    draft("rm -rf /tmp/some/long", { shell: true, macOnly: true }),
  ],
  ["none in an empty shell prompt", screen(box("! "), DIM_HINT), null],
  ["only the stash over an empty shell prompt", screen("  draft stashed", box("! "), DIM_HINT), draft("", { stashed: true })],
])("parseMacDraft: %s", (_, styled, found) => {
  expect(parseMacDraft(styled)).toEqual(found);
});

test("isOutgoingEcho: the box mid-send holds a prefix of the message, after any paste placeholders", () => {
  const msg = "after that, tell me\nthe capital of Portugal";
  const echo = (text: string, shell = false) => isOutgoingEcho({ text, shell }, msg);
  expect(echo("after that, tell me the capital of Portugal")).toBe(true);
  expect(echo("after that, te")).toBe(true); // typing not finished yet
  expect(echo("[Image #1] after that")).toBe(true); // an image send pastes first
  expect(echo("[Pasted text #1 +12 lines]")).toBe(true); // a long message collapses
  expect(echo("fix the flaky test")).toBe(false); // the Mac's own draft, popped back by the submit
  // A bash-mode send: the shell prompt shows the command without its `!`.
  expect(isOutgoingEcho({ text: "git sta", shell: true }, "!git status")).toBe(true);
  expect(isOutgoingEcho({ text: "ls", shell: true }, "!git status")).toBe(false);
});
