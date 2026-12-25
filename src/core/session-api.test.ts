/** `../../test/helpers/home` MUST stay the first import: it redirects CLAUDE0_HOME before `config` freezes its paths. */

import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  pickPane,
  staleDialog,
  landedOnChoice,
  pendingToolFields,
  getTranscript,
  transcriptRevAt,
  slimTurns,
  buildSendPlan,
  inputPending,
  inputBox,
  draftText,
  isSubmittedText,
  trustCursor,
  agentListFocused,
  flattenStyled,
  shellModeInput,
  parseQueuedPending,
  namedQueued,
  rememberQueuedSend,
  sendMessage,
  answerSessionQuestion,
  clarifySessionQuestion,
  interruptSession,
  userEnqueueAfter,
  queuedAtEscape,
  escapeOutcome,
  queuedAtMark,
  clearPaneInput,
  contextUsageFromLines,
  contextWindow,
  pickerCursorText,
  cursorMatches,
  parseModeMenu,
  modeDowns,
  parseStatusline,
  readPaneStatusline,
  commandConfirmation,
  liveDialog,
  isModelSwitchConfirm,
  inputCursor,
  footerFocused,
  stashPresent,
  parseMacDraft,
  isOutgoingEcho,
  parseDialog,
  promptIsFor,
  isModelArg,
  isEffortArg,
  createSession,
  openFork,
  restoreSession,
  seedForkTranscript,
} from "./session-api";
import { parseTranscript } from "./transcript";
import { EVENTS_DIR } from "./hook-events";
import { PENDING_DIR, DECISIONS_DIR } from "./approval";
import { deadPid } from "../../test/helpers/dead-pid";
import { PATHS } from "./config";
import type { ClaudePane } from "./pane-session";
import { fixture } from "../../test/helpers/fixture";
import type { MacDraft, PaneDialog, PendingToolCall, RecordContent, SessionStatus, TranscriptBlock, TranscriptTurn } from "../types";

beforeEach(() => {
  for (const dir of [EVENTS_DIR, PENDING_DIR, DECISIONS_DIR]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
});

const RULE = "─".repeat(40);
const screen = (...rows: string[]) => rows.join("\n");
/** The input box, 36 columns of text wide. */
const box = (...rows: string[]) => screen(RULE, ...rows, RULE);
const SHELL_HINT = "  ! for shell mode";
// Claude Code draws these rows BELOW the statusline.
const NOTIFICATION = "❯ ⧉  dial-priority-score · Enter to open · x to dismiss";

const record = (type: string, content: string | object[], more = {}) =>
  JSON.stringify({ type, timestamp: "2026-12-22T10:00:00.000Z", message: { role: type, content }, ...more });

const claudeIn = (paneId: string, nativeId?: string): ClaudePane => ({
  pane: { paneId, tty: `/dev/pts/${paneId}`, sessionName: "main", windowIndex: 1, windowName: "", currentPath: "/" },
  proc: { pid: 1, tty: `pts/${paneId}`, command: "claude", nativeId, isFork: false },
});

test.each<[string, Parameters<typeof pickPane>, string | null]>([
  ["none once its Claude has exited to the shell", ["s1", [], { "%1": "s1" }, []], null],
  ["the new one when resumed, though the old pane's record remains", ["s1", [claudeIn("%2", "s1")], { "%1": "s1", "%2": "s1" }, []], "%2"],
  ["by the pane's record while Claude boots", ["s2", [claudeIn("%1", "s1"), claudeIn("%2")], { "%1": "s1", "%2": "s2" }, []], "%2"],
  ["a parked job's is its parent's", ["job", [claudeIn("%1", "s1")], {}, [["s1", "job"]]], "%1"],
  ["none for a parked job whose parent exited", ["job", [], { "%1": "s1" }, [["s1", "job"]]], null],
])("pickPane: %s", (_, args, paneId) => {
  expect(pickPane(...args)).toBe(paneId);
});

test("pendingToolFields: a question fills the card's fields; nothing pending sends no key that would overwrite a client's merge", () => {
  const question = { question: "q", header: "h", options: [{ label: "A" }], multiSelect: false, toolUseId: "t" };
  const ask: PendingToolCall = { name: "AskUserQuestion", toolUseId: "t", question, questions: [question] };
  const bash: PendingToolCall = { name: "Bash", toolUseId: "t", command: "ls" };
  expect(pendingToolFields(ask)).toStrictEqual({ pendingTool: ask, openQuestion: question, openQuestions: [question] });
  expect(pendingToolFields(bash)).toStrictEqual({ pendingTool: bash });
  expect(pendingToolFields(null)).toStrictEqual({});
});

test("a transcript's rev holds until something is written, so the phone downloads it only then", async () => {
  mkdirSync(join(PATHS.transcripts, "-repo"), { recursive: true });
  const path = join(PATHS.transcripts, "-repo", "rev-session.jsonl");
  writeFileSync(path, record("user", "hi") + "\n");
  const { rev } = await getTranscript("rev-session");
  expect((await transcriptRevAt("rev-session"))?.rev).toBe(rev);
  appendFileSync(path, record("assistant", "hello") + "\n");
  expect((await transcriptRevAt("rev-session"))?.rev).not.toBe(rev);
  expect(await transcriptRevAt("no-such-session")).toBeNull();
});

const claude = (...content: TranscriptBlock[]): TranscriptTurn => ({ role: "assistant", content });
const call = (name: string, input: Record<string, unknown>, id = "1"): TranscriptBlock => ({ type: "tool_use", id, name, input });

test("slimTurns drops what the phone never draws, and a turn only that leaves empty", () => {
  const drawn: TranscriptBlock[] = [{ type: "text", text: "[Image #1] look" }, { type: "image" }];
  expect<unknown>(
    slimTurns([
      claude({ type: "thinking", text: "secret reasoning" }, ...drawn, { type: "tool_result", tool_use_id: "1", content: "x" }),
      claude({ type: "thinking", text: "x" }),
      claude(),
    ]),
  ).toEqual([
    { role: "assistant", content: drawn },
    { role: "assistant", content: [] },
  ]);
});

test("slimTurns: everything a turn says about itself reaches the phone", () => {
  const turn: TranscriptTurn = {
    role: "user",
    content: [{ type: "text", text: "hi" }],
    at: "2026-08-25T10:00:00.000Z",
    compactSummary: true,
    compact: { trigger: "manual" },
    queued: true,
    command: "/pr-triage",
    bash: { command: "git pull", stdout: "ok", stderr: "" },
    teammate: [{ id: "p0-ui", summary: "2 findings", body: "{}" }],
    taskNotice: "bench finished",
    taskFailed: true,
    turnIndex: 0,
  };
  const plain: TranscriptTurn = { role: "user", content: [{ type: "text", text: "plain" }] };
  expect<unknown>(slimTurns([turn, plain])).toStrictEqual([turn, plain]);
});

const REPORT = "## Findings\n" + "r".repeat(5000);
test.each<[string, TranscriptBlock, unknown]>([
  [
    "a long command is cut, and fields no chip shows are dropped",
    call("Bash", { command: "a".repeat(500), description: "List files", timeout: 9999, content: "x".repeat(9000) }),
    { command: "a".repeat(200) + "…", description: "List files" },
  ],
  [
    "a field an MCP tool sends as another type is dropped",
    call("mcp__x__run", { command: 5, args: ["-v"], file_path: "/a.ts" }),
    { file_path: "/a.ts" },
  ],
  [
    "an agent's type",
    call("Agent", { description: "Trace it", subagent_type: "Explore", prompt: "p" }),
    { description: "Trace it", subagent_type: "Explore" },
  ],
  ["a page's url, no empty field", call("WebFetch", { url: "https://x.y/z", prompt: "", query: "" }), { url: "https://x.y/z" }],
  ["a skill and its arguments", call("Skill", { skill: "code-review", args: "HEAD~1" }), { skill: "code-review", args: "HEAD~1" }],
  [
    "a message to an agent, whole",
    call("SendMessage", { to: "team-lead", summary: "Resend", message: REPORT, content: "## Find…" }),
    { to: "team-lead", summary: "Resend", message: REPORT },
  ],
])("slimTurns keeps %s", (_, block, input) => {
  expect<unknown>(slimTurns([claude(block)])[0]!.content).toEqual([{ ...block, input }]);
});

test("slimTurns: a subagent's hand-back is its report, whole", () => {
  const result: TranscriptBlock = { type: "tool_result", tool_use_id: "h", content: "Report delivered to your caller." };
  expect(slimTurns([claude(call("SubagentHandback", { message: REPORT }, "h")), { role: "user", content: [result] }])).toEqual([
    { role: "assistant", content: [{ type: "text", text: REPORT }] },
  ]);
});

test("slimTurns folds each result into its call: a summary, and a question's answers and when they came", () => {
  const at = "2026-01-01T10:03:00.000Z";
  const result = (tool_use_id: string, content: RecordContent, is_error = false): TranscriptBlock => ({
    type: "tool_result",
    tool_use_id,
    content,
    is_error,
  });
  const ask = (id: string, ...questions: string[]) =>
    call("AskUserQuestion", { questions: questions.map((question) => ({ question })) }, id);
  const answered = 'Your questions have been answered: "Which storage?"="HttpOnly cookie", "Block until live?"="Yes, block".';
  const calls = claude(
    call("Bash", { command: "bun test" }, "ok"),
    call("Bash", { command: "tsc" }, "bad"),
    call("Bash", { command: "sleep 9" }, "running"),
    ask("asked", "Which storage?", "Block until live?"),
    ask("declined", "Pick one"),
  );
  const results: TranscriptTurn = {
    role: "user",
    at,
    content: [
      result("ok", "\n  12 pass\n 0 fail\n\n"),
      result("bad", [{ type: "text", text: "e".repeat(300) + "\nmore" }], true),
      result("asked", answered),
      result("declined", "User declined to answer", true),
    ],
  };
  const slim = slimTurns([calls, results]);
  expect(slim).toHaveLength(1);
  expect(slim[0]!.content).toEqual([
    { type: "tool_use", id: "ok", name: "Bash", input: { command: "bun test" }, result: { ok: true, head: "12 pass", lines: 2 } },
    { type: "tool_use", id: "bad", name: "Bash", input: { command: "tsc" }, result: { ok: false, head: "e".repeat(120) + "…", lines: 2 } },
    { type: "tool_use", id: "running", name: "Bash", input: { command: "sleep 9" } },
    {
      type: "tool_use",
      id: "asked",
      name: "AskUserQuestion",
      input: { description: "Which storage?" },
      result: { ok: true, head: answered, lines: 1 },
      qa: [
        { q: "Which storage?", a: "HttpOnly cookie" },
        { q: "Block until live?", a: "Yes, block" },
      ],
      answeredAt: at,
    },
    {
      type: "tool_use",
      id: "declined",
      name: "AskUserQuestion",
      input: { description: "Pick one" },
      result: { ok: false, head: "User declined to answer", lines: 1 },
      answeredAt: at,
    },
  ]);
});

test("slimTurns: a real question still open shows its first question", () => {
  const [turn] = slimTurns(parseTranscript(fixture("transcripts/askuserquestion.jsonl")));
  expect(turn!.content).toMatchObject([
    { name: "AskUserQuestion", input: { description: "Where should this executable plan file live?" } },
  ]);
});

const A = "/u/a.png";
const paste = (text: string) => ({ kind: "paste", text });
test.each<[string, Parameters<typeof buildSendPlan>, unknown[]]>([
  ["text", ["hello", [], "none"], [{ kind: "text", text: "hello" }]],
  ["text over a draft", ["hello", [], "stash", true], [{ kind: "stash" }, { kind: "text", text: "hello" }]],
  // Cut, so it can never come back as a draft of the user's.
  ["text over a leftover of a sent prompt", ["hello", [], "discard"], [{ kind: "discard" }, { kind: "text", text: "hello" }]],
  ["images alone, in order", ["", [A, "/u/b.png"], "none"], [paste(A), paste("/u/b.png"), { kind: "submit" }]],
  ["an image with a blank caption", ["   ", [A], "discard"], [{ kind: "discard" }, paste(A), { kind: "submit" }]],
  // Claude pops a held stash into the box on submit: a retry Enter there would send the Mac's draft.
  // The caption's space parts it from [Image #1].
  [
    "an image with a caption over a draft",
    ["what is this", [A], "stash", true],
    [{ kind: "stash" }, paste(A), { kind: "literal", text: " what is this" }, { kind: "submit", held: true }],
  ],
])("buildSendPlan: %s", (_, args, steps) => {
  expect<unknown>(buildSendPlan(...args)).toEqual(steps);
});

test("draftText keeps typed newlines and joins what the box wrapped", () => {
  // Real 69-col capture: a blank row, an indented row, a word wrap, and a URL wider than a row.
  expect(draftText(flattenStyled(fixture("viewport/multiline-draft.txt"), true))).toBe(
    "first line short\n" +
      "second line that is long enough that it wraps around the edge of the box, then a few more words\n" +
      "\n" +
      "  indented after a blank\n" +
      "see https://example.com/" +
      "a".repeat(103) +
      "/end ok",
  );
  const full = "word ".repeat(7) + "w"; // fills its row to a word boundary
  expect(draftText(box(`❯ ${full}`, "  next"))).toBe(`${full} next`);
  expect(draftText(box("❯ hi", "  ────── x", "  more"))).toBe("hi\n────── x\nmore");
});

// /rewind put a prompt like this back into the input; a later phone rewind typed onto it and
// submitted `<leftover>/rewind` as a message.
const LONG_PROMPT =
  "- i'd remove the last pain from the table or refine it because it looks like a fillter right now\n" +
  "- shape graph is horizontal rather than vertical, which makes it smaller and harder to read.\n" +
  '- when you say things like "nothing is edited in place" it\'s hard for a reader';
const MIDDLE = LONG_PROMPT.slice(10, 60);

test.each<[string, Parameters<typeof isSubmittedText>, boolean]>([
  ["a whole prompt", [LONG_PROMPT.replace(/\n/g, " "), ["other", LONG_PROMPT]], true],
  ["what a partial cut left, wrapped mid-word", ["- i'd remove the last pain from the ta ble or refine", [LONG_PROMPT]], true],
  ["a scrolled box showing any part of it", [MIDDLE, [LONG_PROMPT], true], true],
  ["not that part in a whole box", [MIDDLE, [LONG_PROMPT]], false],
  ["not a scrolled part that was edited", [`${MIDDLE} edited`, [LONG_PROMPT], true], false],
  ["not new text", ["something I am typing right now at the Mac", [LONG_PROMPT]], false],
  ["not a prompt typed onto", [`${LONG_PROMPT} and one more thing`, [LONG_PROMPT]], false],
  ["not a draft too short to tell", ["yes", ["yes, ship it"]], false],
])("isSubmittedText: %s", (_, args, is) => {
  expect(isSubmittedText(...args)).toBe(is);
});

// The rule above can carry a label; an echoed prompt, a dialog's option and a notification are `❯` rows too.
test.each<[string, string, ReturnType<typeof inputBox>]>([
  ["empty", screen("⏺ ok", box("❯ "), "  ⏸ manual mode on"), { row: 2, rows: 1, above: 0, below: 0 }],
  ["recalling history", screen("── History 2/3 " + RULE, "❯ /model sonnet", RULE), { row: 1, rows: 1, above: 0, below: 0 }],
  ["in shell mode", screen(box("! "), SHELL_HINT), { row: 1, rows: 1, above: 0, below: 0 }],
  ["several rows over a notification", screen(box("❯ one", "  two"), NOTIFICATION), { row: 1, rows: 2, above: 0, below: 0 }],
  ["a dialog in its place", fixture("viewport/model-switch-dialog.plain.txt"), null],
  ["empty under a card that has the keys", fixture("viewport/card-over-box.plain.txt"), null],
  [
    "under a reply that ends like a card",
    screen(RULE, "  1. Press enter", "  esc to cancel", box("❯ ")),
    { row: 4, rows: 1, above: 0, below: 0 },
  ],
  [
    "a question's 'Chat about this' row, which sits under a rule too",
    fixture("viewport/ask-user-question.plain.txt").replace("❯ 1. Red", "  1. Red").replace("  5. Chat about this", "❯ 5. Chat about this"),
    null,
  ],
])("inputBox: %s", (_, capture, found) => {
  expect(inputBox(capture.split("\n"))).toEqual(found);
});

test("a box Claude scrolls: its rows in view count as part of a longer draft", () => {
  const footer = "  0/1M (0%) • master • Sonnet 5.6 (medium)";
  const end = ["● done", `─── ↑ 46 more ${RULE}`, "  draft 60", "", "  draft 61", RULE, footer];
  const middle = [`─── ↑ 12 more ${RULE}`, "  draft 12", "  draft 13", `─── ↓ 13 more ${RULE}`, footer];
  const start = [RULE, "❯ ", "  draft 1", `─── ↓ 25 more ${RULE}`, footer];
  expect(inputBox(end)).toEqual({ row: 2, rows: 3, above: 46, below: 0 });
  expect(inputBox(middle)).toEqual({ row: 1, rows: 2, above: 12, below: 13 });
  expect(inputBox(start)).toEqual({ row: 1, rows: 2, above: 0, below: 25 });
  for (const box of [end, middle, start]) expect(inputPending(box.join("\n"))).toBe(true);
  // The phone can't "use" what it sees only part of.
  expect(parseMacDraft(end.join("\n"))).toEqual({ text: "draft 60\n\ndraft 61", stashed: false, shell: false, macOnly: true });
  expect(inputCursor(middle.join("\n").replace("draft 13", "draft 1\x1b[7m3\x1b[0m"))).toEqual({ row: 13, rows: 27 });
  const shell = [`─── ↑ 5 more ${RULE}`, "!\u00a0echo 5", "  echo 6", RULE, footer, SHELL_HINT].join("\n");
  expect(parseMacDraft(shell)).toMatchObject({ shell: true, macOnly: true });
  expect(inputPending(shell)).toBe(false);
  // A send typed onto this would submit the hidden draft with it.
  expect(inputPending([`─── ↑ 7 more ${RULE}`, "", "", "", RULE, footer].join("\n"))).toBe(true);
});

test.each<[string, string, boolean]>([
  ["an unsent message", screen("⏺ earlier reply", box("❯ [Image #1] what color"), "  0/1000k (0%)"), true],
  ["cleared, its echo above", screen("❯ [Image #1] what color", "  ⎿ [Image #1]", "⏺ Purple.", box("❯ ")), false],
  ["empty over a notification", screen(box("❯ "), "  346.9k/1000k (34%) • main", NOTIFICATION), false],
  ["a draft over a notification", screen(box("❯ half-typed draft"), "  ⏸ manual mode on", NOTIFICATION), true],
  ["the hint shown while a message is queued", screen("  ❯ say guava", box("❯ Press up to edit queued messages")), false],
  ["a shell draft, which only shellModeInput sees", screen(box("! rm -rf build"), SHELL_HINT), false],
])("inputPending: %s", (_, capture, pending) => {
  expect(inputPending(capture)).toBe(pending);
});

test.each<[string, string, string | null]>([
  ["an empty prompt left by a queued command", screen("⏺ done.", box("! "), SHELL_HINT), ""],
  ["a draft", screen(box("! echo hi there"), SHELL_HINT), "echo hi there"],
  // The notification starts with ❯: read as a live normal prompt, it would let a send execute as bash.
  ["a draft over a notification", screen(box("! rm -rf build"), SHELL_HINT, NOTIFICATION), "rm -rf build"],
  ["not a normal prompt under ! output", screen("❯ !ls -la", "!remember: legacy syntax", "⏺ ok", box("❯ "), SHELL_HINT), null],
  ["not a ! row without the hint", screen("⏺ running", "! some stray output line", RULE, "  esc to interrupt"), null],
])("shellModeInput: %s", (_, capture, text) => {
  expect(shellModeInput(capture)).toEqual(text === null ? null : { text });
});

// Lab captures: Downs moved focus into the list, and the cut then left the draft untouched.
test.each<[string, string, string, boolean]>([
  ["an agent's row", "  ● main", "❯ ◯ adr-summarizer  Read every file   idle", true],
  ["the main row", "❯ ● main", "  ◯ adr-summarizer  Read every file   idle", true],
  ["neither", "  ● main", "  ◯ adr-summarizer  Read every file   idle", false],
])("agentListFocused: %s selected", (_, main, agent, focused) => {
  const quoted = "❯ ◯ adr-summarizer  Read every file"; // in the transcript, above the box
  expect(agentListFocused(screen(quoted, box("❯ 1. draft", "  2. dismiss"), "  34.9k/200k (17%)", main, agent))).toBe(focused);
});

// Claude draws ghost text dim inside an EMPTY box; read as a draft, it stops every send.
test.each<[string, string, string]>([
  ["a queued message's ghost", "\x1b[39m❯ \x1b[2mcommit that batch\x1b[0m\n\x1b[38;5;244m──", "❯ \n──"],
  ["a ghost under the cursor cell", "\x1b[38;5;246m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit\x1b[0m", "❯ "],
  ["a ghost ended by normal intensity", "❯ \x1b[2mghost\x1b[22m typed", "❯  typed"],
  ["a ghost over two rows", "❯ \x1b[2mlong ghost\nwrapped tail\x1b[0m end", "❯ \n end"],
  // The "2" in both is a color component, and so is the 22, which must not end a dim span.
  ["not text after a true color", "\x1b[38;2;255;199;153mheader\x1b[39m\n❯ typed", "header\n❯ typed"],
  ["not text after an indexed color", "\x1b[48;5;2mstatus\x1b[0m\n❯ typed", "status\n❯ typed"],
  ["a ghost past a color inside it", "❯ \x1b[2mghost \x1b[38;5;22mstill ghost\x1b[0m typed", "❯  typed"],
  ["not the character under the cursor", "\x1b[39m❯ hel\x1b[7ml\x1b[0mo\n  end\x1b[7m \x1b[0m", "❯ hello\n  end "],
  ["a hyperlink's address, not its text", "\x1b]8;id=1;https://example.com\x1b\\/rc\x1b]8;;\x1b\\ tail", "/rc tail"],
])("flattenStyled drops %s", (_, styled, typed) => {
  expect(flattenStyled(styled, true)).toBe(typed);
});

const op = (operation: string, content?: string | null, timestamp = "2026-12-20T21:43:30.187Z") =>
  JSON.stringify({ type: "queue-operation", operation, content, timestamp });
const enqueue = (...messages: string[]) => messages.map((m) => op("enqueue", m));
const DEQUEUE = op("dequeue", null);
const NOTICE = "<task-notification>\n<task-id>b1</task-id></task-notification>";
const ENQUEUED = Date.parse("2026-12-20T21:43:30.187Z");
const landedAt = (sentAtMs: number) => record("user", "x", { promptSource: "queued", sentAtMs });
const ran = (name: string, args: string) =>
  record("user", `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`);

test.each<[string, string[], ReturnType<typeof parseQueuedPending>]>([
  ["each message, oldest first", enqueue("a", "b"), ["a", "b"]],
  ["a dequeue takes the oldest", [...enqueue("a", "b"), DEQUEUE], ["b"]],
  ["a remove takes the one it names", [...enqueue("a", "b", "c"), op("remove", "c"), op("remove", "a")], ["b"]],
  ["popAll takes all", [...enqueue("a", "b"), op("popAll", "a"), op("popAll", "b")], []],
  ["a task notification is not shown, but holds its place", [...enqueue(NOTICE, "mine"), DEQUEUE], ["mine"]],
  [
    "nor is another session's message, with the usual line above it or bare",
    enqueue(
      'Another Claude session sent a message:\n<agent-message from="x">report</agent-message>',
      '<agent-message from="a1">\n[Subagent hand-back] …\n  Report\n</agent-message>',
      '<cross-session-message from="uds:/1.sock" from-name="throxy-8a" from-mode="prompting">\nAck.\n</cross-session-message>',
      "mine",
    ),
    ["mine"],
  ],
  [
    "a torn line and an unknown operation are skipped",
    [...enqueue("kept"), '{"type":"queue-operation","operation":"enq', op("compact", "x")],
    ["kept"],
  ],
  // Claude's dequeue can take a NEWER entry than the oldest, which the record doesn't say: what has
  // arrived in the conversation since is no longer queued.
  [
    "one that arrived as a prompt is gone",
    [...enqueue("old", "new"), DEQUEUE, op("remove", "old"), record("user", [{ type: "text", text: "new" }])],
    [],
  ],
  [
    "one that arrived mid-turn is gone",
    [
      ...enqueue("a", "b"),
      DEQUEUE,
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "b" } }),
    ],
    [],
  ],
  ["the same words sent again have not arrived", [...enqueue("again"), DEQUEUE, ...enqueue("again")], ["again"]],
  ["a command that ran is gone", [...enqueue("stale", "/x:grill-me if needed"), DEQUEUE, ran("x:grill-me", "if needed")], []],
  ["one without arguments too", [...enqueue("stale", "/compact"), DEQUEUE, ran("compact", "")], []],
  ["one queued without its plugin's name too", [...enqueue("stale", "/grill-me now"), DEQUEUE, ran("x:grill-me", "now")], []],
  [
    "the same command with other arguments is not it",
    [...enqueue("stale", "/grill-me now"), DEQUEUE, ran("x:grill-me", "later")],
    ["/grill-me now"],
  ],
  // Claude writes no text for a message queued during a compaction.
  ["one without text is its time", [op("enqueue")], [{ enqueuedAt: ENQUEUED }]],
  ["one without text takes its own dequeue", [op("enqueue"), ...enqueue("b"), DEQUEUE], ["b"]],
  [
    "one without text arrived when a prompt was sent just before it",
    [...enqueue(NOTICE), op("enqueue"), DEQUEUE, landedAt(ENQUEUED - 16)],
    [],
  ],
  ["or at that very moment", [op("enqueue"), landedAt(ENQUEUED)], []],
  ["another prompt's time is not it", [op("enqueue"), landedAt(ENQUEUED - 500)], [{ enqueuedAt: ENQUEUED }]],
])("parseQueuedPending: %s", (_, lines, pending) => {
  expect(parseQueuedPending(lines)).toEqual(pending);
});

test("namedQueued: a text-less entry takes the text of the bridge's send that queued it, else drops", () => {
  const at = Date.now();
  rememberQueuedSend("/t/a.jsonl", at - 400, at + 150, "proceed with the still open now");
  expect(namedQueued(["kept", { enqueuedAt: at }], ["/t/a.jsonl"])).toEqual(["kept", "proceed with the still open now"]);
  expect(namedQueued([{ enqueuedAt: at }], ["/t/other.jsonl"])).toEqual([]); // another session's file
  expect(namedQueued([{ enqueuedAt: at + 5000 }], ["/t/a.jsonl"])).toEqual([]); // typed in the terminal
  const old = at - 7_200_000;
  rememberQueuedSend("/t/b.jsonl", old - 400, old + 150, "two hours ago");
  expect(namedQueued([{ enqueuedAt: old }], ["/t/b.jsonl"])).toEqual([]); // past the hour
  // overlapping sends: each names one entry, never both
  rememberQueuedSend("/t/c.jsonl", at, at + 1000, "A");
  rememberQueuedSend("/t/c.jsonl", at + 500, at + 1500, "B");
  expect(namedQueued([{ enqueuedAt: at + 700 }, { enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["A", "B"]);
  // …and keep their pairing once the first is dequeued
  expect(namedQueued([{ enqueuedAt: at + 900 }], ["/t/c.jsonl"])).toEqual(["B"]);
});

const tokens = (input_tokens: number, more = {}) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", usage: { input_tokens, ...more } } });
const compacted = (postTokens?: number) =>
  JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 141_560, postTokens } });
const SUMMARY = JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: 'the "usage" so far' } });
// Claude Code's <synthetic> replies, and replies it writes again after a compaction.
const UNMEASURED = tokens(0, { cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

test.each<[string, string[], number | null]>([
  [
    "the last reply's, cached or not",
    [tokens(10), tokens(552, { cache_creation_input_tokens: 365, cache_read_input_tokens: 177862 })],
    178779,
  ],
  ["a reply that measured nothing doesn't count", [tokens(88_370), UNMEASURED], 88_370],
  ["a compaction's, when newer", [tokens(141_301), compacted(4_640), SUMMARY, UNMEASURED], 4_640],
  ["the first reply after a compaction measures again", [tokens(141_301), compacted(4_640), SUMMARY, tokens(9_000)], 9_000],
  ["unknown after a compaction that doesn't say, never the count before it", [tokens(141_301), compacted()], null],
  ["unknown before any reply", [record("user", "hi")], null],
])("contextUsageFromLines: %s", (_, lines, used) => {
  expect(contextUsageFromLines(lines)).toEqual(used === null ? null : { tokens: used });
});

test("contextWindow: the hook log's size wins over the statusline's; the statusline fills in without it", () => {
  writeFileSync(
    join(EVENTS_DIR, "cw-hook.jsonl"),
    JSON.stringify({ session_id: "cw-hook", hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 200_000 } }) +
      "\n",
  );
  expect(contextWindow("cw-hook", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(200_000);
  expect(contextWindow("cw-none", "88.4k/1M (8%) • main • Opus 5.5 (high)")).toBe(1_000_000);
  expect(contextWindow("cw-none", "141.3k/200k (70%)")).toBe(200_000);
  expect(contextWindow("cw-none", "main | Opus 5.5 | ctx 12%")).toBeUndefined();
  expect(contextWindow("cw-none", undefined)).toBeUndefined();
});

// Shapes from a live claude 2.1.x capture-pane.

const PICKER_STAGE1 = `
  Rewind
  Restore the code and/or conversation to the point before…
    Reply with exactly the word: ALPHA
    No code changes
    Reply with exactly the word: BETA
    No code changes
  ❯ Reply with exactly the word: GAMMA
    No code changes
    (current)
  enter to continue · esc to cancel`;

const MENU_NO_CODE = `
  Rewind
  ❯ 1. Restore conversation
    2. Summarize from here
    3. Summarize up to here`;

const MENU_WITH_CODE = `
  Rewind
  ❯ 1. Restore code and conversation
    2. Restore conversation
    3. Restore code
    4. Summarize from here
    5. Summarize up to here`;

test("pickerCursorText: reads the selected (❯) checkpoint, ignoring the footer in either capitalization", () => {
  const onFooter = (footer: string) => `Restore the code and/or conversation\n  ❯ ${footer} · esc to cancel`;
  expect(pickerCursorText(onFooter("enter to continue"))).toBeNull();
  expect(pickerCursorText(onFooter("Enter to continue"))).toBeNull();
  expect(pickerCursorText(PICKER_STAGE1)).toBe("Reply with exactly the word: GAMMA");
  expect(pickerCursorText("no picker here")).toBeNull();
});

test("cursorMatches: truncated cursor text is accepted as a prefix of the full message", () => {
  expect(cursorMatches("Reply with exactly the word: GA…", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Reply with exactly the word: GAMMA", "Reply with exactly the word: GAMMA")).toBe(true);
  expect(cursorMatches("Totally different", "Reply with exactly the word: GAMMA")).toBe(false);
  expect(cursorMatches("ab", "abcdef")).toBe(false); // too short to trust
});

test("modeDowns: how far each restore mode is down the menu, with and without changed files", () => {
  const downs = (menu: string, mode: "conversation" | "both") => modeDowns(parseModeMenu(menu), mode);
  expect(downs(MENU_NO_CODE, "conversation")).toBe(0);
  expect(downs(MENU_NO_CODE, "both")).toBe(0); // no file changed, so it does the same
  expect(downs(MENU_WITH_CODE, "both")).toBe(0);
  expect(downs(MENU_WITH_CODE, "conversation")).toBe(1);
  expect(downs("no menu", "conversation")).toBe(-1);
});

test("a session with no Claude running takes no keys", async () => {
  for (const act of [(id: string) => sendMessage(id, "hi"), interruptSession, clearPaneInput])
    expect(await act("ghost-session")).toEqual({ ok: false, reason: "no-pane" });
});

/** An open question in the hook log and, with a `hookPid`, the hook that holds it for the phone. */
function askQuestion(id: string, hookPid?: number): void {
  const questions = [{ question: "Pick", header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false }];
  const event = { hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "tu", tool_input: { questions } };
  writeFileSync(join(EVENTS_DIR, `${id}.jsonl`), JSON.stringify({ session_id: id, ...event }) + "\n");
  const hold = { sessionId: id, kind: "question", tool_use_id: "tu", pid: hookPid };
  if (hookPid) writeFileSync(join(PENDING_DIR, `${id}.json`), JSON.stringify(hold));
}
const decision = (id: string): unknown => JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), "utf8"));

test("the hook holding a question takes its answer, or that it goes unanswered, with no pane", async () => {
  askQuestion("answered", process.pid);
  expect(await answerSessionQuestion("answered", [1], "tu")).toEqual({ ok: true });
  expect(decision("answered")).toMatchObject({ kind: "question", tool_use_id: "tu", answers: { Pick: "B" } });
  askQuestion("clarified", process.pid);
  expect(await clarifySessionQuestion("clarified", "tu")).toEqual({ ok: true });
  expect(decision("clarified")).toMatchObject({ kind: "question", tool_use_id: "tu", clarify: true });
  expect(decision("clarified")).not.toHaveProperty("answers");
});

test("no decision is written for a question that is gone, isn't the card's, or that no live hook holds", async () => {
  askQuestion("held", process.pid);
  askQuestion("on-screen");
  askQuestion("abandoned", await deadPid());
  for (const act of [(id: string, tu: string) => answerSessionQuestion(id, [0], tu), clarifySessionQuestion]) {
    expect(await act("ghost-session", "tu")).toEqual({ ok: false, reason: "no-question" });
    expect(await act("held", "tu-stale")).toEqual({ ok: false, reason: "stale-question" });
    // Both go on to the pane, and there is none.
    expect(await act("on-screen", "tu")).toEqual({ ok: false, reason: "no-pane" });
    expect(await act("abandoned", "tu")).toEqual({ ok: false, reason: "no-pane" });
  }
  expect(readdirSync(DECISIONS_DIR)).toEqual([]);
});

test("userEnqueueAfter: a user's message queued past the mark, even if already drained", async () => {
  const path = join(PATHS.dir, "q-live.jsonl");
  const before = op("enqueue", "earlier") + "\n";
  const mark = { path, size: before.length };
  const queuedBy = (...lines: string[]) => {
    writeFileSync(path, before + lines.map((l) => l + "\n").join(""));
    return userEnqueueAfter(mark, 100);
  };
  expect(await queuedBy()).toBe(false);
  expect(await queuedBy(op("enqueue", "M"), DEQUEUE)).toBe(true);
  expect(await queuedBy(op("enqueue"))).toBe(true); // Claude writes no text for one queued during a compaction
  expect(await queuedBy(op("enqueue", NOTICE))).toBe(false);
  expect(await userEnqueueAfter({ path: join(PATHS.dir, "missing.jsonl"), size: 0 }, 100)).toBe(false);
  // Claude's write lands mid-poll, the first read seeing only a torn line
  writeFileSync(path, before + '{"type":"queue-oper');
  const pending = userEnqueueAfter(mark, 500);
  await Bun.sleep(120);
  writeFileSync(path, before + op("enqueue", "M") + "\n");
  expect(await pending).toBe(true);
});

test("queuedAtMark: the queue as it stood at the mark — the drain the Escape writes after it is ignored", async () => {
  const path = join(PATHS.dir, "q-escape.jsonl");
  const queued = op("enqueue", "M") + "\n";
  writeFileSync(path, queued + DEQUEUE + "\n" + record("user", "M") + "\n");
  expect(await queuedAtMark({ path, size: queued.length })).toBe(true); // Escape before Claude took M
  expect(await queuedAtMark({ path, size: Bun.file(path).size })).toBe(false); // M already dequeued
  expect(await queuedAtMark({ path: join(PATHS.dir, "missing.jsonl"), size: 0 })).toBeUndefined();
  // A text-less enqueue doesn't count: the op log can leave one undrained for good.
  writeFileSync(path, op("enqueue") + "\n");
  expect(await queuedAtMark({ path, size: Bun.file(path).size })).toBe(false);
});

test("queuedAtEscape: a message Claude writes only with the Escape's auto-submit, or whose compaction the Escape canceled", async () => {
  const path = join(PATHS.dir, "q-late.jsonl");
  const before = op("enqueue") + "\n"; // queued during a compaction, before the mark
  const mark = { path, size: before.length };
  const canceled = JSON.stringify({
    type: "system",
    subtype: "local_command",
    content: "<local-command-stdout>Compaction canceled.</local-command-stdout>",
  });
  const queuedBy = (...lines: string[]) => {
    writeFileSync(path, before + lines.map((l) => l + "\n").join(""));
    return queuedAtEscape(mark);
  };
  expect(await queuedBy(op("enqueue", NOTICE))).toBe(false); // a Monitor's, right after a revert
  // Shapes from a Claude Code 2.1.329 lab run.
  expect(await queuedBy(DEQUEUE, canceled)).toBe(true);
  expect(await queuedBy(canceled)).toBe(false); // nothing was queued
  expect(await queuedBy(DEQUEUE)).toBe(false); // taken at the compaction's end, then reverted
  const pending = queuedBy();
  await Bun.sleep(80);
  writeFileSync(path, before + op("enqueue", "M") + "\n" + DEQUEUE + "\n");
  expect(await pending).toBe(true);
});

// Shapes and timings from a Claude Code 2.1.x lab run: the marker lands up to ~100ms after idle.
test("escapeOutcome: a marker is kept, an unanswered prompt is a revert only once Claude is idle", async () => {
  const path = join(PATHS.dir, "esc-outcome.jsonl");
  const at = "2026-12-22T10:00:00.000Z";
  const rec = (...args: Parameters<typeof record>) => record(...args) + "\n";
  const prompt = rec("user", "write a story");
  const marker = rec("user", [{ type: "text", text: "[Request interrupted by user]" }]);
  const reply = rec("assistant", [{ type: "text", text: "Once" }]);
  const fast = { settleMs: 80, deadlineMs: 400 };
  let status: SessionStatus | null = "ready";
  let box = "";
  let top = RULE;
  const run = (size = prompt.length) =>
    escapeOutcome(
      async () => ({ path, size }),
      async () => status,
      async () => [top, ...box.split("\n").map((l, i) => (i || top !== RULE ? `  ${l}` : `❯ ${l}`)), RULE].join("\n"),
      fast,
    );

  writeFileSync(path, prompt);
  expect(await run()).toEqual({ outcome: "reverted", text: "write a story", at });
  // Trailing records that answer nothing don't hide the prompt.
  writeFileSync(path, prompt + rec("user", "a skill's body", { isMeta: true }) + rec("assistant", "sub", { isSidechain: true }));
  expect(await run()).toMatchObject({ outcome: "reverted" });

  // The first answer is still being written: nothing in the file yet, and the Escape missed.
  writeFileSync(path, prompt);
  status = "running";
  expect(await run()).toBeNull();
  // A background agent keeps the status busy, but the prompt is back in the input box.
  box = "write a\nstory"; // wrapped by the box
  expect(await run()).toMatchObject({ outcome: "reverted" });
  // A draft at the Mac is not the prompt, even one that starts like it.
  for (box of ["write a", "[Image #1]", "write a story about rain"]) expect(await run()).toBeNull();
  top = `─── ↑ 3 more ${RULE}`;
  box = "a story";
  expect(await run()).toMatchObject({ outcome: "reverted" });
  top = RULE;
  box = "";
  // No status to go by: never hand back a message that may be getting its answer.
  status = null;
  expect(await run()).toEqual({ outcome: "kept" });

  // Idle first, the marker a beat later.
  status = "ready";
  const late = run();
  await Bun.sleep(40);
  writeFileSync(path, prompt + marker);
  expect(await late).toEqual({ outcome: "kept" });
  // An earlier turn's marker says nothing about this Escape.
  writeFileSync(path, marker + prompt);
  expect(await run(marker.length + prompt.length)).toMatchObject({ outcome: "reverted" });

  // The turn had finished before the Escape; and a Stop that beat the prompt into the file.
  writeFileSync(path, prompt + reply);
  expect(await run()).toEqual({ outcome: "kept" });
  const early = run();
  await Bun.sleep(200);
  writeFileSync(path, prompt + reply + rec("user", "and another"));
  expect(await early).toMatchObject({ outcome: "reverted", text: "and another" });
});

test.each<[string, string, ReturnType<typeof parseStatusline>]>([
  ["the current Opus", "0/1000k (0%) • master • Opus 5.6 (1M context) • high", { model: "opus[1m]", effort: "high" }],
  // Bare `/model opus` renders without "(1M context)" yet runs 1M.
  ["the current Opus, unsuffixed, effort in brackets", "30.0k/1M (3%) • main • Opus 5.6 (high)", { model: "opus[1m]", effort: "high" }],
  // The `opus` alias resolves to the current one, so an older one must not mark its row.
  ["an older Opus", "0/1000k (0%) • main • Opus 5 (1M context) • high", { model: "claude-opus-5[1m]", effort: "high" }],
  ["an older Opus with a minor version", "• b • Opus 5.5 (high)", { model: "claude-opus-5-5", effort: "high" }],
  ["Sonnet", "12.3k/200k (6%) • feat/x • Sonnet 5.5 (xhigh)", { model: "sonnet", effort: "xhigh" }],
  ["Fable, no effort", "• b • Fable 5.2", { model: "fable" }],
  ["a branch ending in an effort's name", "12.3k/200k (6%) • feat/high • Haiku 4.5", { model: "haiku" }],
  ["a branch that is one", "0/1k (0%) • high • Opus 5.6 • max", { model: "opus[1m]", effort: "max" }],
  ["another statusline", "some unrelated text with no bullets", {}],
])("parseStatusline: %s", (_, line, shown) => {
  expect(parseStatusline(line)).toStrictEqual(shown);
});

test("readPaneStatusline: anchors on a 1M-sized token fragment", async () => {
  const cap = "❯ \n  30.0k/1M (3%) • main • Opus 5.6 (medium)\n";
  expect(await readPaneStatusline("unused", cap)).toEqual({
    statusline: "30.0k/1M (3%) • main • Opus 5.6 (medium)",
    model: "opus[1m]",
    effort: "medium",
  });
});

const LOW = "Set effort level to low (saved as your default for new sessions)";
const TOAST = fixture("viewport/effort-toast-running.plain.txt");
const TOASTED =
  "Set effort level to medium (saved as your default for new sessions): Balanced approach with standard implementation and testing";
const EARLIER = screen("❯ /effort medium", "  ⎿  Set effort level to medium", "❯ /model sonnet");

const ULTRA = "Ultracode on (this session only): dynamic workflows on every task. Effort stays medium.";
test.each<[string, Parameters<typeof commandConfirmation>, string | null]>([
  [
    "its line, wrapped, without the effort indicator under it",
    [
      screen(
        "❯ /effort low",
        "  ⎿  Set effort level to low (saved as your default for new",
        "     sessions): Quick, straightforward implementation with",
        "     minimal overhead",
        " ".repeat(43) + "○ low · /effort",
        RULE,
      ),
      "/effort low",
    ],
    `${LOW}: Quick, straightforward implementation with minimal overhead`,
  ],
  ["its own line, not an earlier switch's", [`${EARLIER}\n  ⎿  Set model to Sonnet 5.5`, "/model sonnet"], "Set model to Sonnet 5.5"],
  ["nothing while only an earlier switch's shows", [EARLIER, "/model sonnet"], null],
  [
    "nothing for a command that only starts the same",
    [screen("❯ /model opus[1m]", "  ⎿  Set model to Opus 5.5 (1M context)", "❯ /model opu"), "/model opus"],
    null,
  ],
  [
    "nothing for the same command before a later prompt",
    [screen("❯ /effort low", `  ⎿  ${LOW}`, "❯ run the tests", "✻ Working…", "", box("❯ ")), "/effort low"],
    null,
  ],
  ["ultracode's own line", [screen("❯ /effort ultracode", `  ⎿  ${ULTRA}`, "", box("❯ ")), "/effort ultracode"], ULTRA],
  ["ultracode's toast mid-turn", [screen("  331", " ".repeat(31) + ULTRA, box("❯ ")), "/effort ultracode"], ULTRA],
  // Mid-turn nothing is echoed: the line is a toast above the box, which lingers.
  ["the toast mid-turn", [TOAST, "/effort medium"], TOASTED],
  ["nothing for a toast that was already up", [TOAST, "/effort medium", TOASTED], null],
  ["nothing for another's toast under its echo", [screen("❯ /effort low", "", `                 ${LOW}`, box("❯ ")), "/effort low"], null],
])("commandConfirmation: %s", (_, args, line) => {
  expect(commandConfirmation(...args)).toBe(line);
});

test("a directory that is gone is refused, never opened in $HOME; so is a session with no transcript", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const gone = join(PATHS.dir, "does-not-exist-repo");
  expect(await createSession(gone, "x", id)).toEqual({ ok: false, reason: "no-repo" });
  expect(await openFork(null, id, gone, {})).toEqual({ ok: false, reason: "no-repo" });
  expect(await restoreSession(id, gone)).toEqual({ ok: false, reason: "no-repo" });
  expect(await restoreSession(id, PATHS.dir)).toEqual({ ok: false, reason: "no-transcript" });
});

test("seedForkTranscript: the fork starts with its parent's history, and a file Claude already wrote stays", async () => {
  const projects = join(PATHS.dir, "projects");
  mkdirSync(join(projects, "-repo"), { recursive: true });
  writeFileSync(join(projects, "-repo", "parent.jsonl"), "history\n");
  const fork = join(projects, "-repo", "fork.jsonl");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\n");
  writeFileSync(fork, "history\nfirst turn\n");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\nfirst turn\n");
  expect(readdirSync(join(projects, "-repo")).sort()).toEqual(["fork.jsonl", "parent.jsonl"]);
});

test("only a listed model or effort is typed into a pane", () => {
  expect(["opus[1m]", "default", "opus ", "gpt4", ""].filter(isModelArg)).toEqual(["opus[1m]", "default"]);
  expect(["max", "ultracode", "extreme", ""].filter(isEffortArg)).toEqual(["max", "ultracode"]);
});

// Claude Code 2.1.281 opens the gate on "No, exit", where a blind Enter quits claude; 2.1.353 reworded it.
const REWORDED =
  " Trust this folder?\n\n /tmp/project\n\n Files here can run code without asking. Learn more\n\n ❯ No, exit\n   Yes, I trust this folder";
test.each<[string, string, string | null]>([
  ["on No", fixture("viewport/trust-gate.plain.txt"), "No, exit"],
  ["on No, reworded", REWORDED, "No, exit"],
  ["on Yes", REWORDED.replace("❯ No", "  No").replace("  Yes", "❯ Yes"), "Yes, I trust this folder"],
  ["not a prompt that quotes it", "The message was Trust this folder?\n❯ No, exit", null],
  ["not an echoed prompt", screen("❯ yes, trust it", "⏺ ok", box("❯ ")), null],
])("trustCursor: %s", (_, capture, option) => {
  expect(trustCursor(capture)).toBe(option);
});

const viewport = (name: string) => fixture(`viewport/${name}.plain.txt`);
const PERMISSION = ["/permissions to let auto mode decide", "Do you want to proceed?"];

test.each<[string, string, PaneDialog | null]>([
  [
    "a model switch's confirm",
    viewport("model-switch-dialog"),
    {
      text: [
        "Switch model?",
        "Your next response will be slower and use more tokens",
        "This conversation is cached for the current model. Switching to Sonnet 5.5 means the full history gets re-read on your next message.",
      ],
      options: ["Yes, switch to Sonnet 5.5", "No, go back"],
      cursor: 0,
    },
  ],
  [
    "the model picker, its cursor on the current one",
    viewport("model-picker"),
    {
      text: [
        "Select model",
        "Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names, specify with --model.",
      ],
      options: [
        "Default (recommended) Opus 5.5 · Best for everyday, complex tasks",
        "Opus Opus 5.5 · Best for everyday, complex tasks",
        "Fable Fable 5.1 · Most capable for your hardest and longest-running tasks",
        "Sonnet Sonnet 5.5 · Efficient for routine tasks",
        "Haiku ✔ Haiku 4.5 · Fastest for quick answers",
      ],
      cursor: 4,
    },
  ],
  [
    "a permission prompt from its header through its framed command",
    viewport("permission-prompt-main-rule"),
    {
      text: [
        "Bash command",
        "Create empty file lab-main.txt",
        "touch lab-main.txt",
        "Rule Bash(touch *) from project local settings overrides auto mode.",
        ...PERMISSION,
      ],
      options: ["Yes", "No"],
      cursor: 0,
    },
  ],
  [
    "a subagent's prompt to write a file",
    viewport("permission-prompt-subagent-write"),
    {
      text: ["Create file · from the general-purpose agent", "notes.md", "1 hi", "Do you want to create notes.md?"],
      options: ["Yes", "No"],
      cursor: 0,
    },
  ],
  [
    "a prompt taller than the pane, with the command rows left on screen",
    viewport("permission-prompt-ask-rule"),
    {
      text: [
        '"""',
        `open(B+'cro-registry-update-v3.sql','w').write(sql); print("sql ready", len(sql))`,
        "EOF",
        "dbq-write throxy @/home/marcel/dev/throxy/.plans/nacar-l1-sourcing/cro-registry-update-v3.sql",
        "Ask rule Bash(dbq-write *) overrides auto mode for this command.",
        ...PERMISSION,
      ],
      options: ["Yes", "Yes, and don’t ask again for: python3 -", "No"],
      cursor: 0,
      clipped: true,
    },
  ],
  [
    "a list without numbers",
    viewport("trust-gate"),
    {
      text: [
        "Accessing workspace:",
        "/home/marcel/dev/lab",
        "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If",
        "not, take a moment to review what's in this folder first.",
        "Claude Code'll be able to read, edit, and execute files here.",
        "Security guide",
      ],
      options: ["No, exit", "Yes, I trust this folder"],
      cursor: 0,
    },
  ],
  [
    "a plan, whose numbered steps are text",
    screen(
      "❯ plan it",
      RULE,
      " Here is Claude's plan:",
      " 1. Edit a",
      " 2. Edit b",
      "",
      " Proceed?",
      " ❯ 1. Yes, auto-accept",
      "   2. No, keep planning",
    ),
    {
      text: ["Here is Claude's plan:", "1. Edit a", "2. Edit b", "Proceed?"],
      options: ["Yes, auto-accept", "No, keep planning"],
      cursor: 0,
    },
  ],
  [
    "a card over the empty input box",
    viewport("card-over-box"),
    {
      text: ["Teach auto mode about your environment?", "Auto mode works better when it knows your environment. Takes about a minute."],
      options: ["Yes", "Not now", "Don't show again"],
      cursor: 0,
    },
  ],
  [
    "a notice without options, never an echoed prompt as its cursor",
    screen("❯ my earlier prompt", "● reply", RULE, " File sync is offline", " Enter to continue"),
    { text: ["File sync is offline"], options: [], cursor: -1 },
  ],
  // A /model switch once captured the confirm's border as the last row.
  ["none caught mid-paint, with nothing under its border", screen("⏺ ok", "▔▔▔▔▔▔▔▔▔▔", "", "  "), null],
  ["none while the input box shows", viewport("running"), null],
])("parseDialog: %s", (_, capture, dialog) => {
  expect(parseDialog(capture)).toEqual(dialog);
});

test("parseDialog: a tall prompt anchors on its own rule, however far above the options", () => {
  const body = Array.from({ length: 50 }, (_, i) => `${i + 1} + line ${i + 1}`);
  const capture = screen(RULE, " Edit file", ...body.map((l) => `   ${l}`), " Do you want to make this edit?", " ❯ 1. Yes", "   2. No");
  expect(parseDialog(capture)).toEqual({
    text: ["Edit file", ...body, "Do you want to make this edit?"],
    options: ["Yes", "No"],
    cursor: 0,
  });
});

const PYTHON = { name: "Bash", command: "python3 -c 'import time; time.sleep(90)'" };
const HEREDOC = screen(
  "python3 - <<'EOF'",
  '"""',
  `open(B+'cro-registry-update-v3.sql','w').write(sql); print("sql ready", len(sql))`,
  "EOF",
  "dbq-write throxy @/home/marcel/dev/throxy/.plans/nacar-l1-sourcing/cro-registry-update-v3.sql",
);
const ECHOES = screen(...Array.from({ length: 34 }, (_, i) => `echo line ${i + 1}`), "rm -rf scratchdir");
const SUBAGENT = viewport("permission-prompt-subagent");
const from = (agent: string) => SUBAGENT.replace(" · from the general-purpose agent", agent);
const WRITE_ROWS = viewport("permission-prompt-subagent-write").split("\n");
/** Header and top rule scrolled off, with no `│` gutter left. */
const NO_HEADER = screen(...WRITE_ROWS.slice(WRITE_ROWS.findIndex((l) => l.startsWith("╌"))));

test.each<[string, string, Parameters<typeof promptIsFor>[1], boolean]>([
  ["its own command", viewport("permission-prompt-main-rule"), { name: "Bash", command: "touch lab-main.txt" }, true],
  ["not another command", viewport("permission-prompt-main-rule"), { name: "Bash", command: "touch other.txt" }, false],
  ["a tool without a command, under a header that names no subagent", viewport("permission-prompt-main-rule"), { name: "Write" }, true],
  ["not a subagent's, even for the same command", SUBAGENT, { name: "Bash", command: "touch lab-probe.txt" }, false],
  ["not a subagent's over the main thread's running tool", viewport("permission-prompt-subagent-over-tool"), PYTHON, false],
  ["not a subagent's without a command", viewport("permission-prompt-subagent-write"), { name: "Write" }, false],
  ["not a subagent's whose header a narrow pane wraps", from(" · from the general-purpose\n agent"), { name: "Write" }, false],
  ["not a subagent's with a dot in its type", from(" · from the .plan-reviewer agent"), { name: "Write" }, false],
  ["not a subagent's from a plugin", from(" · from the plugin:reviewer agent"), { name: "Write" }, false],
  // Taller than the pane: the header is off screen, so the command rows in view decide.
  ["a tall one whose rows are the command's", viewport("permission-prompt-subagent-tall"), { name: "Bash", command: ECHOES }, true],
  ["not a tall one of another command", viewport("permission-prompt-subagent-tall"), PYTHON, false],
  ["a tall one of a heredoc", viewport("permission-prompt-ask-rule"), { name: "Bash", command: HEREDOC }, true],
  ["not a tall one, for a tool without a command", viewport("permission-prompt-subagent-tall"), { name: "Write" }, false],
  ["not one with its header scrolled off", NO_HEADER, { name: "Write" }, false],
  ["not a command with no framed rows to compare", viewport("permission-prompt"), PYTHON, false],
  ["a tool without a command, with no framed rows", viewport("permission-prompt"), { name: "WebFetch" }, true],
  // A pending Agent call is the subagent itself, never the tool a prompt asks about.
  ["not an Agent call", viewport("permission-prompt"), { name: "Agent" }, false],
  ["not without a dialog", screen("⏺ ok", box("❯ ")), PYTHON, false],
])("promptIsFor: %s", (_, capture, tool, is) => {
  expect(promptIsFor(capture, tool)).toBe(is);
});

test("liveDialog: over a running turn only a dialog with options counts — Ctrl+O's transcript view hides the box too", () => {
  const confirm = fixture("viewport/model-switch-dialog-running.plain.txt");
  const view = fixture("viewport/transcript-view-running.plain.txt");
  expect(liveDialog("running", confirm)?.options).toEqual(["Yes, switch to Haiku 4.5", "No, go back"]);
  expect(liveDialog("running", view)).toBe(null);
  expect(liveDialog("waiting", view)?.options).toEqual([]);
  expect(liveDialog("ready", confirm)).toBe(null);
  expect(liveDialog("ready", viewport("card-over-box"))?.options).toEqual(["Yes", "Not now", "Don't show again"]);
  expect(liveDialog(null, confirm)).toBe(null);
});

test("isModelSwitchConfirm: only the switch confirm with its cursor on Yes", () => {
  const d = parseDialog(fixture("viewport/model-switch-dialog-running.plain.txt"))!;
  expect(isModelSwitchConfirm(d)).toBe(true);
  expect(isModelSwitchConfirm({ ...d, cursor: 1 })).toBe(false);
  expect(isModelSwitchConfirm(parseDialog(fixture("viewport/model-picker.plain.txt"))!)).toBe(false);
});

const TOP = fixture("viewport/input-cursor-top.txt");
test.each<[string, string, { cursor: ReturnType<typeof inputCursor>; footer: boolean }]>([
  ["the input's top row", TOP, { cursor: { row: 0, rows: 3 }, footer: false }],
  ["a wrapped input", fixture("viewport/input-cursor-wrapped.txt"), { cursor: { row: 0, rows: 4 }, footer: false }],
  ["nowhere: Claude hides the cell while its terminal is unfocused", TOP.replaceAll("\x1b[7m", ""), { cursor: null, footer: false }],
  ["the footer's background task", fixture("viewport/footer-focused.txt"), { cursor: null, footer: true }],
  ["the footer's background task, under a draft", fixture("viewport/footer-focused-draft.txt"), { cursor: null, footer: true }],
  ["the task manager over the box", fixture("viewport/shell-details.txt"), { cursor: null, footer: false }],
  // Its own widget, drawn in reverse.
  ["the input over a notification", `${TOP.trimEnd()}\n\x1b[7m${NOTIFICATION}\x1b[0m\n`, { cursor: { row: 0, rows: 3 }, footer: false }],
])("focus on %s", (_, styled, { cursor, footer }) => {
  expect(inputCursor(styled)).toEqual(cursor);
  expect(footerFocused(styled)).toBe(footer);
});

const plainOf = (name: string) => flattenStyled(fixture(`viewport/${name}.txt`), false);
const BELOW = plainOf("stash-marker-below");
test.each<[string, string, boolean]>([
  ["at the end of the status line (2.1.358)", BELOW, true],
  ["on its own row in a narrow pane", plainOf("stash-marker-below-narrow"), true],
  ["with more drawn after it", BELOW.replace("draft stashed", "draft stashed · 1 shell"), true],
  // A draft that fills the window leaves no row above the box's top rule.
  [
    "under a box at the window's top",
    screen(...BELOW.split("\n").slice(BELOW.split("\n").findIndex((l) => l.startsWith("❯\u00a0")) - 1)),
    true,
  ],
  ["above the box (2.1.326)", plainOf("stash-marker-draft"), true],
  ["above the box, as `› stashed` before that", plainOf("stash-marker"), true],
  ["none", plainOf("input-cursor-top"), false],
  ["no box", plainOf("shell-details"), false],
])("stashPresent: %s", (_, capture, present) => {
  expect(stashPresent(capture)).toBe(present);
});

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

test("staleDialog refuses a tap from a card for another dialog, even when the option label matches", () => {
  const up = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  const cardText = ["Allow this bash command?", "ls"];
  expect(staleDialog(up, { option: 0, label: "Yes" }, cardText)).toBe(true);
  expect(staleDialog(up, "dismiss", cardText)).toBe(true);
  expect(staleDialog(up, { option: 0, label: "Yes" }, up.text)).toBe(false);
  expect(staleDialog(up, "dismiss", up.text)).toBe(false);
  expect(staleDialog(up, { option: 1, label: "Yes" }, up.text)).toBe(true); // label moved
  expect(staleDialog(up, { option: 0, label: "Yes" }, ["Allow this bash", "command?", "rm -rf  build"])).toBe(false); // re-wrapped by a resize
});

test("landedOnChoice refuses Enter on a dialog swapped in during the cursor walk, even when the landing label matches", () => {
  const card = ["Allow this bash command?", "ls"];
  const choice = { option: 0, label: "Yes" };
  // The tapped dialog was answered at the desk mid-walk and another prompt with the same "Yes" took its place.
  const swapped = { text: ["Allow this bash command?", "rm -rf build"], options: ["Yes", "No"], cursor: 0 };
  expect(landedOnChoice(swapped, choice, card)).toBe(false);
  expect(landedOnChoice({ ...swapped, text: card }, choice, card)).toBe(true);
  expect(landedOnChoice({ ...swapped, text: card, cursor: 1 }, choice, card)).toBe(false); // walk didn't land
  expect(landedOnChoice({ ...swapped, text: card, options: ["No", "Yes"] }, choice, card)).toBe(false); // label moved
  expect(landedOnChoice(null, choice, card)).toBe(false); // dialog gone
  expect(landedOnChoice(swapped, choice)).toBe(true); // no card text: pinned to the label alone
});
