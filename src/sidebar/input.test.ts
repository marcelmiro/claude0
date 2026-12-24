import { expect, test } from "bun:test";
import { parseInput, type InputEvent } from "./input";

test("each key, click and focus report the terminal sends decodes to one event, or to none", () => {
  const key = (name: string, mods: { ch?: string; shift?: boolean; ctrl?: boolean } = {}): InputEvent[] => [{ type: "key", name, ...mods }];
  const cases: [string, bytes: string, InputEvent[]][] = [
    ["j", "j", key("j", { ch: "j", shift: false })],
    ["J", "J", key("j", { ch: "J", shift: true })],
    ["?", "?", key("?", { ch: "?", shift: false })],
    ["Enter", "\r", key("enter")],
    ["Tab", "\t", key("tab")],
    ["Backspace", "\x7f", key("backspace")],
    ["Backspace as ^H", "\b", key("backspace")],
    ["Option+Backspace, as tmux relays it", "\x1b\x7f", key("w", { ctrl: true })],
    ["Escape", "\x1b", key("escape")],
    ["^C", "\x03", key("c", { ctrl: true })],
    ["^D", "\x04", key("d", { ctrl: true })],
    ["^J, not Enter", "\n", key("j", { ctrl: true })],
    ["^K", "\x0b", key("k", { ctrl: true })],
    ["^U", "\x15", key("u", { ctrl: true })],
    ["^W", "\x17", key("w", { ctrl: true })],
    ["^G, never g", "\x07", []],
    ["^N, never n", "\x0e", []],
    ["Up", "\x1b[A", key("up")],
    ["Down", "\x1b[B", key("down")],
    ["Shift+Up", "\x1b[1;2A", key("up", { shift: true })],
    ["Shift+Down", "\x1b[1;2B", key("down", { shift: true })],
    ["Ctrl+Up", "\x1b[1;5A", key("up")],
    ["Page Up", "\x1b[5~", key("pageup")],
    ["Page Down", "\x1b[6~", key("pagedown")],
    ["Ctrl+Shift+J, tmux 3.4", "\x1b[74;6u", key("j", { ctrl: true, shift: true })],
    ["Ctrl+Shift+J, by its unshifted code", "\x1b[106;6u", key("j", { ctrl: true, shift: true })],
    ["Ctrl+Shift+K, tmux 3.4", "\x1b[75;6u", key("k", { ctrl: true, shift: true })],
    ["Ctrl+Shift+J, tmux 3.5", "\x1b[27;6;74~", key("j", { ctrl: true, shift: true })],
    ["Ctrl+Shift+K, tmux 3.5", "\x1b[27;6;107~", key("k", { ctrl: true, shift: true })],
    ["Ctrl+J as an extended key, never j", "\x1b[106;5u", []],
    ["Shift+Enter as an extended key", "\x1b[13;2u", []],
    ["Ctrl+Shift+G as an extended key", "\x1b[71;6u", []],
    ["click", "\x1b[<0;12;5M", [{ type: "click", x: 12, y: 5 }]],
    ["release", "\x1b[<0;12;5m", []],
    ["right click", "\x1b[<2;3;3M", []],
    ["mouse motion", "\x1b[<35;3;3M", []],
    ["wheel up", "\x1b[<64;1;1M", [{ type: "wheel", dir: -1 }]],
    ["wheel down", "\x1b[<65;1;1M", [{ type: "wheel", dir: 1 }]],
    ["focus in", "\x1b[I", [{ type: "focus", in: true }]],
    ["focus out", "\x1b[O", [{ type: "focus", in: false }]],
  ];
  for (const [name, bytes, want] of cases) expect(parseInput(bytes), name).toEqual(want);
});

test("what arrives in one read comes out in order", () => {
  expect(parseInput("\x1b[I\x1b[<0;4;7Mj\x1b[A\r").map((e) => (e.type === "key" ? e.name : e.type))).toEqual([
    "focus",
    "click",
    "j",
    "up",
    "enter",
  ]);
});
