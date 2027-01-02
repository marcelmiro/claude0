import { expect, test } from "bun:test";
import type { SlimTurn } from "../types";
import { C } from "../sidebar/ansi";
import { markdown, paintLine, plain, renderTranscript, wrap } from "./render";

const NOW = new Date(2026, 10, 5, 15, 0).getTime();
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
const text = (role: "user" | "assistant", t: string, mins?: number): SlimTurn => ({
  role,
  content: [{ type: "text", text: t }],
  ...(mins !== undefined ? { at: at(mins) } : {}),
});
const tool = (name: string, input: Record<string, string>, ok = true, head = ""): SlimTurn => ({
  role: "assistant",
  content: [{ type: "tool_use", id: name + Math.random(), name, input, result: { ok, head, lines: 1 } }],
});
const render = (turns: SlimTurn[], extra: { lastPromptAt?: number; cwd?: string } = {}) =>
  renderTranscript(turns, { width: 40, now: NOW, ...extra });
const lines = (turns: SlimTurn[], extra = {}) => render(turns, extra).lines.map(plain);

test("wrap: a soft break drops the space it lands on, a hard one keeps indentation, a long word splits", () => {
  const wrapped = (t: string, max: number) => wrap([{ t }], max).map((l) => l.map((s) => s.t).join(""));
  expect(wrapped("aaa bbb ccc", 7)).toEqual(["aaa bbb", "ccc"]);
  expect(wrapped("a\n  b", 10)).toEqual(["a", "  b"]);
  expect(wrapped("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
});

test("a prompt sits on a band behind ❯, a reply behind ● with its styles and code band", () => {
  const doc = render([text("user", "fix the bug"), text("assistant", "Done — **fixed**:\n\n```\nx = 1\n```"), text("user", "[a\nb]")]);
  expect(doc.lines.map(plain)).toEqual(["❯ fix the bug", "", "● Done — fixed:", "  ", "   x = 1", "", "❯ [a", "  b]"]);
  expect(doc.lines.map((l) => l.band === C.surface)).toEqual([true, false, false, false, true, false, true, true]);
  expect(doc.prompts).toEqual([0, 6]);
  expect(doc.lines[2]!.spans.find((s) => s.t === "fixed")?.bold).toBe(true);
});

test("commands, bash, markers, compaction, answered questions, thinking", () => {
  const out = lines([
    { role: "user", content: [], command: "/pr-triage 12" },
    { role: "user", content: [], bash: { command: "ls", stdout: "a\nb\nc\nd\ne", stderr: "" } },
    text("user", "[Request interrupted by user]"),
    text("user", "[File: /u/uploads/1b2c/report.pdf]"),
    { role: "user", content: [{ type: "text", text: "summary" }], compactSummary: true },
    { role: "assistant", content: [{ type: "thinking", text: "hmm" }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "q", name: "AskUserQuestion", input: {}, qa: [{ q: "Ship?", a: "Yes" }] }],
    },
  ]);
  expect(out).toEqual([
    "❯ /pr-triage 12",
    "",
    "! ls",
    "  ⎿ a",
    "    b",
    "    c",
    "    … +2 lines",
    "",
    "⊘ Request interrupted by user",
    "",
    "❯ [File: /u/uploads/1b2c/report.pdf]",
    "",
    "────────────── compacted ──────────────",
    "",
    "● Asked: Ship?",
    "  ⎿ Yes",
  ]);
});

test("tool calls: one line, portkey's argument, relative path; failures show their head", () => {
  const out = lines([tool("Read", { file_path: "/repo/src/a.ts" }), tool("Bash", { command: "bun test\nmore" }, false, "1 fail")], {
    cwd: "/repo",
  });
  expect(out).toEqual(["● Read src/a.ts", "", "● Bash bun test …", "  ⎿ 1 fail"]);
});

test("three tool-only turns fold into a tally, unless they are the work since the newest prompt", () => {
  const burst = [
    tool("Read", { file_path: "/r/a.ts" }),
    tool("Read", { file_path: "/r/b.ts" }),
    tool("Edit", { file_path: "/r/a.ts" }, false),
  ].map((t, i) => ({ ...t, at: at(30 - i) }));
  const turns = [text("user", "go", 31), ...burst];
  const draw = (lastPromptMin: number) =>
    renderTranscript(turns, { width: 80, now: NOW, lastPromptAt: NOW - lastPromptMin * 60_000 })
      .lines.map(plain)
      .filter((l) => l.startsWith("●"));
  expect(draw(10)).toEqual(["● 3 tool calls · 1 failed · Read ×2, Edit · a.ts, b.ts"]);
  turns.splice(2, 0, { role: "assistant", content: [{ type: "thinking", text: "Now the next." }], at: at(30) }); // drawn nowhere here
  expect(draw(10)).toEqual(["● 3 tool calls · 1 failed · Read ×2, Edit · a.ts, b.ts"]);
  expect(draw(31)).toEqual(["● Read /r/a.ts", "● Read /r/b.ts", "● Edit /r/a.ts"]);
});

test("a delivery is one dim line: summary, else idle for a bare ping, else the body's first line", () => {
  const tm = (id: string, summary: string, body: string): SlimTurn => ({
    role: "user",
    content: [],
    teammate: [{ id, summary, body }],
  });
  expect(
    lines([
      tm("std", "2 findings", "{}"),
      tm("ux", "", '{"type":"idle_notification"}'),
      tm("throxy-8a", "", "\nAck: watcher stopped.\n\nMore."),
    ]).filter(Boolean),
  ).toEqual(["↳ std: 2 findings", "↳ ux: idle", "↳ throxy-8a: Ack: watcher stopped."]);
});

test("a turn over five minutes after the last gets its time on the right, by day", () => {
  const minutesAgo = (...date: [number, number, number, number, number]) => (NOW - new Date(...date).getTime()) / 60_000;
  const doc = render([
    text("user", "a", minutesAgo(2026, 7, 24, 13, 6)),
    text("assistant", "b", minutesAgo(2026, 7, 24, 13, 7)),
    text("user", "c", minutesAgo(2026, 10, 4, 13, 6)),
    text("user", "d", minutesAgo(2026, 10, 5, 9, 5)),
  ]);
  expect(doc.lines.map((l) => l.right?.t ?? plain(l)).filter(Boolean)).toEqual([
    "24/08 13:06",
    "❯ a",
    "● b",
    "Yesterday 13:06",
    "❯ c",
    "09:05",
    "❯ d",
  ]);
});

test("markdown: marked's entities undone, lists, code on a band, aligned tables", () => {
  const md = markdown("a & b <c> 'q'\n\n- one\n- two\n\n```\nx = 1\n```\n\n| a | bb |\n|---|---|\n| 1 | 2 |", 30);
  expect(md.map(plain)).toEqual(["a & b <c> 'q'", "", "• one", "• two", "", " x = 1", "", "a  bb", "─  ──", "1  2"]);
  expect(md[5]!.band).toBe(C.surface);
});

test("paintLine pads to width, fills the band, highlights the current match strongest", () => {
  const line = { spans: [{ t: "hello world" }], band: C.surface };
  const out = paintLine(line, 15, [{ from: 6, to: 11, current: true }]);
  expect(Bun.stringWidth(out.replace(/\x1b\[[0-9;]*m/g, ""))).toBe(15);
  expect(out).toContain("\x1b[0;1;38;2;16;16;16;48;2;255;199;153mworld");
  expect(out).toContain("48;2;28;28;28mhello ");
});
