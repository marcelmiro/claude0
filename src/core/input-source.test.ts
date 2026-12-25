import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { markPortkeySource, sourceForSession, clearSource, handOverSource, SOURCE_DIR } from "./input-source";
import { EVENTS_DIR, eventLogPath } from "./hook-events";
import { saveSubscription, removeSubscription } from "./web-push";
import type { HookEvent, InputSource } from "../types";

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

const prompt = (text: string, prompt_id: string): Partial<HookEvent> => ({ hook_event_name: "UserPromptSubmit", prompt: text, prompt_id });
const tool: Partial<HookEvent> = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" };
const phone = prompt("from phone", "p1");
const desk = prompt("typed at desk", "p2");
const injected = prompt("<task-notification>\n<task-id>abc</task-id>", "p3");
const portkey = { source: "portkey", deviceId: "iphone-1" } as const;
const tui = { source: "tui" } as const;

/** `atSend` is the log when the phone's input was marked, `now` the log when a push is decided; `text` null for an approval. */
test.each<[string, { atSend: Partial<HookEvent>[]; text: string | null; now: Partial<HookEvent>[] }, InputSource]>([
  ["the phone's prompt", { atSend: [], text: "from phone", now: [phone] }, portkey],
  ["an approval from the phone in a turn typed at the desk", { atSend: [desk, tool], text: null, now: [desk, tool] }, portkey],
  ["a prompt typed at the desk after the phone's", { atSend: [], text: "from phone", now: [phone, desk] }, tui],
  // Claude logs a finished background task as its own UserPromptSubmit. The prompt_id anchor can't
  // save this one: the marker is written on send, so it names the previous turn.
  [
    "a background task finishing after the phone's prompt",
    { atSend: [prompt("earlier", "p0")], text: "from phone", now: [prompt("earlier", "p0"), phone, injected] },
    portkey,
  ],
  [
    "a subagent handing back after it",
    { atSend: [], text: "from phone", now: [phone, prompt('<agent-message from="x">done</agent-message>', "p2")] },
    portkey,
  ],
  [
    "another session's message after it",
    {
      atSend: [],
      text: "from phone",
      now: [
        phone,
        prompt(
          '<cross-session-message from="uds:/x.sock" from-name="tf-1578-de" from-mode="prompting">\nTF-1578: ignore\n</cross-session-message>',
          "p2",
        ),
      ],
    },
    portkey,
  ],
  ["a desk prompt after it, then a background task", { atSend: [], text: "from phone", now: [phone, desk, injected] }, tui],
  // Consumed inside the tool loop, it never fires its own UserPromptSubmit.
  ["a phone message queued into a desk turn", { atSend: [desk, tool], text: "queued", now: [desk, tool] }, portkey],
  [
    "a phone message queued into a background task's turn",
    { atSend: [desk, injected, tool], text: "queued", now: [desk, injected, tool] },
    portkey,
  ],
  ["its prompt rotated out of the log", { atSend: [], text: "from phone", now: [tool, { hook_event_name: "Stop" }] }, tui],
  ["an approval with no prompt in the log", { atSend: [], text: null, now: [{ hook_event_name: "SessionStart" }] }, tui],
])("who gave a session its latest input: %s", (_name, { atSend, text, now }, source) => {
  writeLog("s", atSend);
  markPortkeySource("s", { deviceId: "iphone-1", text: text ?? undefined });
  writeLog("s", now);
  expect(sourceForSession("s")).toEqual(source);
});

test("a session the phone never drove is the terminal's, and so is one taken over at the Mac mid-turn", () => {
  writeLog("s", [phone, tool]);
  expect(sourceForSession("s")).toEqual(tui);
  markPortkeySource("s", { deviceId: "iphone-1", text: "from phone" });
  expect(sourceForSession("s")).toEqual(portkey);
  clearSource("s");
  expect(sourceForSession("s")).toEqual(tui);
});

test("a send that names no device is still the phone's", () => {
  writeLog("s", [phone]);
  markPortkeySource("s", { text: "from phone" });
  expect(sourceForSession("s")).toEqual({ source: "portkey" });
});

const subscribe = (deviceId: string) =>
  saveSubscription(deviceId, { endpoint: "https://push.example/x", keys: { p256dh: "k", auth: "a" } });

test("handOverSource moves the push target to the device that opened the thread, if it can take a push", () => {
  removeSubscription("ipad-1");
  writeLog("s", [phone]);
  markPortkeySource("s", { deviceId: "iphone-1", text: "from phone" });
  handOverSource("s", "ipad-1");
  expect(sourceForSession("s")).toEqual(portkey);
  subscribe("ipad-1");
  handOverSource("s", "ipad-1");
  expect(sourceForSession("s")).toEqual({ source: "portkey", deviceId: "ipad-1" });
});

test("handOverSource never makes a TUI-driven session push", () => {
  subscribe("ipad-1");
  writeLog("s", [desk]);
  handOverSource("s", "ipad-1"); // no marker
  expect(sourceForSession("s")).toEqual(tui);

  // A marker shadowed by a newer typed turn stays shadowed: the anchors are kept.
  writeLog("s", [phone]);
  markPortkeySource("s", { deviceId: "iphone-1", text: "from phone" });
  writeLog("s", [phone, desk]);
  handOverSource("s", "ipad-1");
  expect(sourceForSession("s")).toEqual(tui);
});
