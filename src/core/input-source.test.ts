import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { markPortkeySource, sourceForSession, clearSource, handOverSource, SOURCE_DIR } from "./input-source";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import { saveSubscription, removeSubscription } from "./web-push";
import type { HookEvent } from "../types";

beforeEach(() => {
  for (const dir of [EVENTS_DIR, SOURCE_DIR]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
});

function writeLog(id: string, events: Partial<HookEvent>[]): void {
  const lines = events.map((e) => JSON.stringify({ session_id: id, ...e })).join("\n");
  writeFileSync(eventLogPath(id), lines + "\n");
}

test('"tui" when no marker exists', () => {
  writeLog("s1", [{ hook_event_name: "UserPromptSubmit", prompt: "hi", prompt_id: "p1" }]);
  expect(sourceForSession("s1")).toEqual({ source: "tui" });
});

test('"portkey" with deviceId when marker text equals the last UserPromptSubmit.prompt', () => {
  writeLog("s2", [{ hook_event_name: "UserPromptSubmit", prompt: "fix the bug", prompt_id: "p1" }]);
  markPortkeySource("s2", { deviceId: "iphone-1", text: "fix the bug" });
  expect(sourceForSession("s2")).toEqual({ source: "portkey", deviceId: "iphone-1" });
});

test('"portkey" when marker turnPromptId equals the last UserPromptSubmit.prompt_id (approval-after-TUI-prompt)', () => {
  // TUI typed the prompt; portkey approved a tool mid-turn (no text marker).
  writeLog("s3", [
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "turn-9" },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" },
  ]);
  markPortkeySource("s3", { deviceId: "ipad-1" }); // no text ⇒ anchors turn-9
  expect(sourceForSession("s3")).toEqual({ source: "portkey", deviceId: "ipad-1" });
});

test('"tui" when a newer UserPromptSubmit follows the anchor turn', () => {
  writeLog("s4", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s4", { deviceId: "iphone-1", text: "from phone" });
  writeLog("s4", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "p2" },
  ]);
  expect(sourceForSession("s4")).toEqual({ source: "tui" });
});

test('a background task finishing mid-turn does NOT shadow the marker (still "portkey")', () => {
  // Claude logs a finished background task as its own UserPromptSubmit. The prompt_id anchor
  // can't save this path: the marker is written on send, so it names the previous turn ("p0").
  writeLog("s10", [{ hook_event_name: "UserPromptSubmit", prompt: "earlier", prompt_id: "p0" }]);
  markPortkeySource("s10", { deviceId: "ipad-1", text: "from phone" });
  writeLog("s10", [
    { hook_event_name: "UserPromptSubmit", prompt: "earlier", prompt_id: "p0" },
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>abc</task-id>", prompt_id: "p2" },
  ]);
  expect(sourceForSession("s10")).toEqual({ source: "portkey", deviceId: "ipad-1" });
});

test('a subagent hand-back does NOT shadow the marker (still "portkey")', () => {
  writeLog("s11", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s11", { deviceId: "ipad-1", text: "from phone" });
  writeLog("s11", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "UserPromptSubmit", prompt: '<agent-message from="x">done</agent-message>', prompt_id: "p2" },
  ]);
  expect(sourceForSession("s11")).toEqual({ source: "portkey", deviceId: "ipad-1" });
});

test('a peer session\'s message does NOT shadow the marker (still "portkey")', () => {
  markPortkeySource("s13", { deviceId: "ipad-1", text: "from phone" });
  writeLog("s13", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    {
      hook_event_name: "UserPromptSubmit",
      prompt:
        '<cross-session-message from="uds:/x.sock" from-name="tf-1578-de" from-mode="prompting">\nTF-1578: ignore\n</cross-session-message>',
      prompt_id: "p2",
    },
  ]);
  expect(sourceForSession("s13")).toEqual({ source: "portkey", deviceId: "ipad-1" });
});

test("a message queued into a task-notification's turn attributes via prompt_id", () => {
  // The injected turn is the active turn here, so the prompt_id anchor must read the latest
  // prompt of any kind.
  writeLog("s12", [
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "turn-1" },
    { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>abc</task-id>", prompt_id: "turn-2" },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" },
  ]);
  markPortkeySource("s12", { deviceId: "iphone-1", text: "queued from phone" }); // anchors turn-2
  expect(sourceForSession("s12")).toEqual({ source: "portkey", deviceId: "iphone-1" });
});

test("a real typed prompt AFTER the portkey turn still shadows, even with an injection after it", () => {
  writeLog("s13", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s13", { deviceId: "ipad-1", text: "from phone" });
  writeLog("s13", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "p2" },
    { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>abc</task-id>", prompt_id: "p3" },
  ]);
  expect(sourceForSession("s13")).toEqual({ source: "tui" });
});

test('"portkey" for a message queued mid-turn (no UPS of its own — prompt_id anchor)', () => {
  // A message consumed inside the tool loop never fires its own UserPromptSubmit.
  writeLog("s7", [
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "turn-4" },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" },
  ]);
  markPortkeySource("s7", { deviceId: "iphone-1", text: "queued from phone" });
  expect(sourceForSession("s7")).toEqual({ source: "portkey", deviceId: "iphone-1" });
});

test('rotation: anchor UserPromptSubmit rotated out of the log ⇒ "tui", never a stuck "portkey"', () => {
  markPortkeySource("s5", { deviceId: "iphone-1", text: "the original message" });
  writeLog("s5", [{ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1" }, { hook_event_name: "Stop" }]);
  expect(sourceForSession("s5")).toEqual({ source: "tui" });
});

test('markPortkeySource(id) with no UserPromptSubmit writes an empty marker ⇒ stays "tui"', () => {
  writeLog("s6", [{ hook_event_name: "SessionStart" }]);
  markPortkeySource("s6");
  expect(sourceForSession("s6")).toEqual({ source: "tui" });
});

test('pre-web-push marker (no deviceId) still attributes "portkey" with deviceId undefined', () => {
  writeLog("s8", [{ hook_event_name: "UserPromptSubmit", prompt: "old marker", prompt_id: "p1" }]);
  markPortkeySource("s8", { text: "old marker" });
  const src = sourceForSession("s8");
  expect(src).toEqual({ source: "portkey" }); // toEqual: a deviceId key holding undefined still matches
});

test('clearSource drops the marker ⇒ "tui" (Mac takeover mid-turn)', () => {
  writeLog("s9", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" },
  ]);
  markPortkeySource("s9", { deviceId: "iphone-1", text: "from phone" });
  expect(sourceForSession("s9")).toEqual({ source: "portkey", deviceId: "iphone-1" });
  clearSource("s9");
  expect(sourceForSession("s9")).toEqual({ source: "tui" });
  clearSource("s9");
});

const subscribe = (deviceId: string) =>
  saveSubscription(deviceId, { endpoint: "https://push.example/x", keys: { p256dh: "k", auth: "a" } });

test("handOverSource moves the push target to the device that opened the thread", () => {
  subscribe("ipad-1");
  writeLog("s10", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s10", { deviceId: "iphone-1", text: "from phone" });
  handOverSource("s10", "ipad-1");
  expect(sourceForSession("s10")).toEqual({ source: "portkey", deviceId: "ipad-1" });
  // A later send from the first device takes it back.
  markPortkeySource("s10", { deviceId: "iphone-1", text: "from phone" });
  expect(sourceForSession("s10")).toEqual({ source: "portkey", deviceId: "iphone-1" });
});

test("handOverSource skips a device with no push subscription (the push would be lost)", () => {
  removeSubscription("ipad-1");
  writeLog("s13", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s13", { deviceId: "iphone-1", text: "from phone" });
  handOverSource("s13", "ipad-1");
  expect(sourceForSession("s13")).toEqual({ source: "portkey", deviceId: "iphone-1" });
});

test("handOverSource never makes a TUI-driven session push", () => {
  subscribe("ipad-1");
  writeLog("s11", [{ hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "p1" }]);
  handOverSource("s11", "ipad-1"); // no marker
  expect(sourceForSession("s11")).toEqual({ source: "tui" });

  // A marker shadowed by a newer typed turn stays shadowed: the anchors are kept.
  writeLog("s12", [{ hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" }]);
  markPortkeySource("s12", { deviceId: "iphone-1", text: "from phone" });
  writeLog("s12", [
    { hook_event_name: "UserPromptSubmit", prompt: "from phone", prompt_id: "p1" },
    { hook_event_name: "UserPromptSubmit", prompt: "typed at desk", prompt_id: "p2" },
  ]);
  handOverSource("s12", "ipad-1");
  expect(sourceForSession("s12")).toEqual({ source: "tui" });
});
