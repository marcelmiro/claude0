/** Must stay the first import: it redirects $HOME before `config` freezes `EVENTS_DIR`. */

import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  readEvents,
  eventsNewestFirst,
  eventSourcedStatus,
  pendingToolCall,
  sessionPendingToolCall,
  eventLogPath,
  EVENTS_DIR,
  logQuestionClosed,
  compactionInFlight,
  typedPromptAfter,
  contextWindowSize,
  stopCarriesContextWindow,
} from "./hook-events";
import { fixture } from "../../test/helpers/fixture";
import { parseHookEvent } from "./claude-formats";
import type { HookEvent, SessionStatus } from "../types";

beforeEach(() => {
  rmSync(EVENTS_DIR, { recursive: true, force: true });
  mkdirSync(EVENTS_DIR, { recursive: true });
});

function writeLog(sessionId: string, events: HookEvent[]): void {
  writeFileSync(eventLogPath(sessionId), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function ev(partial: Partial<HookEvent> & { hook_event_name: HookEvent["hook_event_name"] }, transcript: string): HookEvent {
  return { session_id: "s", cwd: "/tmp", transcript_path: transcript, ...partial };
}

/** Where the writer moved what it had so far to `.old`. */
const ROTATED = "rotated";
type Log = (Parameters<typeof ev>[0] | typeof ROTATED)[];

const pre = (tool_use_id: string, tool_name = "Bash", more: Partial<HookEvent> = {}) =>
  ({ hook_event_name: "PreToolUse", tool_name, tool_use_id, ...more }) as const;
const post = (tool_use_id: string, more: Partial<HookEvent> = {}) => ({ hook_event_name: "PostToolUse", tool_use_id, ...more }) as const;
const ask = (tool_use_id: string, more: Partial<HookEvent> = {}) =>
  pre(tool_use_id, "AskUserQuestion", {
    tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
    ...more,
  });
const typed = { hook_event_name: "UserPromptSubmit", prompt: "do X" } as const;
const stop = { hook_event_name: "Stop" } as const;

function writeSession(id: string, log: Log): void {
  const cut = log.indexOf(ROTATED);
  const events = (part: Log) => part.flatMap((e) => (e === ROTATED ? [] : ev(e, "x")));
  if (cut >= 0) {
    writeLog(id, events(log.slice(0, cut)));
    renameSync(eventLogPath(id), `${eventLogPath(id)}.old`);
  }
  writeLog(id, events(log.slice(cut + 1)));
}

// event.sh stamps logged_at on every line that is Claude Code's own input.
const cw = (n: number) => ({ logged_at: 1, context_window: { context_window_size: n } });

test.each<[string, Log, number | null]>([
  [
    "the newest main-thread event's",
    [
      { ...pre("t1"), ...cw(1_000_000) },
      { ...stop, ...cw(200_000) },
      { hook_event_name: "SubagentStop", agent_id: "a1", ...cw(1_000_000) },
      typed,
    ],
    200_000,
  ],
  [
    "not a subagent's tool call",
    [
      { ...stop, ...cw(200_000) },
      { ...pre("t1"), agent_id: "a1", ...cw(1_000_000) },
    ],
    200_000,
  ],
  // Then the statusline takes over.
  [
    "none once Claude Code stops sending it",
    [
      { ...stop, ...cw(1_000_000) },
      { ...stop, logged_at: 2 },
    ],
    null,
  ],
  ["past a close claude0 logged itself", [{ ...stop, ...cw(1_000_000) }, post("tu1")], 1_000_000],
  ["from the rotated half", [{ ...stop, ...cw(1_000_000) }, ROTATED, typed], 1_000_000],
  ["none in a log without tool or Stop events", [{ hook_event_name: "Notification" }], null],
])("contextWindowSize: %s", (_name, log, size) => {
  writeSession("w", log);
  expect(contextWindowSize("w")).toBe(size);
});

test("stopCarriesContextWindow: reads a Stop logged with spaced JSON, as the logger keeps payload spacing", () => {
  const spaced = (o: object) => JSON.stringify(o, null, 1).replace(/\n/g, " ");
  expect(stopCarriesContextWindow(spaced({ session_id: "s", hook_event_name: "Stop" }))).toBe(false);
  expect(
    stopCarriesContextWindow(spaced({ session_id: "s", hook_event_name: "Stop", context_window: { context_window_size: 200_000 } })),
  ).toBe(true);
  expect(stopCarriesContextWindow(spaced({ hook_event_name: "UserPromptSubmit" }))).toBeNull();
});

test.each<[string, Log, SessionStatus]>([
  // A lost PostToolUse leaves the old call open. Pairing it would read `ready` here and send a
  // false turn-end ping every cycle.
  ["a call left open by an earlier turn doesn't stop a running one", [pre("tu_old"), stop, typed], "running"],
  ["the newest event decides", [typed, pre("tu_1"), stop], "ready"],
  ["an event that says nothing is skipped", [stop, { hook_event_name: "SubagentStop" }], "ready"],
  ["a log of only those is idle, not null", [{ hook_event_name: "SubagentStop" }], "idle"],
])("eventSourcedStatus: %s", (_name, log, status) => {
  writeSession("s", log);
  expect(eventSourcedStatus("s")).toBe(status);
});

test("a session with no log has no status, events or pending call", () => {
  expect(eventSourcedStatus("none")).toBeNull();
  expect(readEvents("none")).toEqual([]);
  expect([...eventsNewestFirst("none")]).toEqual([]);
  expect(contextWindowSize("none")).toBeNull();
  expect(compactionInFlight("none")).toBeNull();
  expect(typedPromptAfter("none", 0)).toBeNull();
});

test("eventsNewestFirst is readEvents reversed across the rotated .old half, lines longer than the read window, a torn line and blanks", () => {
  const id = "sess-tail";
  const big = "y".repeat(200 * 1024); // spans several 64KB windows
  const old = [
    ev({ hook_event_name: "SessionStart" }, "x"),
    { ...ev({ hook_event_name: "PostToolUse", tool_use_id: "tu_big" }, "x"), tool_response: big },
    ev({ hook_event_name: "Stop" }, "x"),
  ];
  writeFileSync(`${eventLogPath(id)}.old`, old.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(
    eventLogPath(id),
    [
      JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: `é${big}` }, "x")),
      "",
      '{"hook_event_name":"PreToolUse", "tool_n', // torn mid-write
      JSON.stringify(ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1" }, "x")),
    ].join("\n"), // no trailing newline: the last line still counts
  );
  const full = readEvents(id);
  expect(full.map((e) => e.hook_event_name)).toEqual(["SessionStart", "PostToolUse", "Stop", "UserPromptSubmit", "PreToolUse"]);
  expect([...eventsNewestFirst(id)]).toEqual(full.reverse());
});

const plan = pre("p1", "ExitPlanMode");
const sub = { agent_id: "a1" };

test.each<[string, Log, string | null]>([
  ["the open one, not one that finished", [pre("tu_old", "Read"), post("tu_old"), pre("tu_new")], "tu_new"],
  ["none once closed", [pre("tu_1"), post("tu_1")], null],
  // A PostToolUse can get lost: a Bash that spawned a detached process holds the hook's pipe open.
  ["none from before the last Stop", [pre("tu_dangling"), stop], null],
  ["one opened after it", [pre("tu_stale"), stop, typed, pre("tu_live")], "tu_live"],
  ["none when the Stop came after a rotation", [pre("tu_old"), ROTATED, stop], null],
  ["one still open across a rotation", [pre("tu_open"), ROTATED, pre("tu_done", "Read"), post("tu_done")], "tu_open"],
  // A subagent's events carry its parent's session id, and background agents keep opening tools
  // while the main thread is blocked on a question.
  ["the main thread's question, not a subagent's newer tool", [ask("tu_ask"), pre("tu_sub", "Bash", sub)], "tu_ask"],
  ["none for a subagent's tool alone", [pre("tu_sub", "Bash", sub)], null],
  ["a subagent's question, which the hook holds too", [ask("tu_sub_ask", sub)], "tu_sub_ask"],
  ["a held question, through a subagent's prompt", [ask("tu_ask"), { ...typed, ...sub }], "tu_ask"],
  // Escape at the picker logs no PostToolUse and no Stop.
  ["none once the turn after an escaped question starts", [ask("tu_ask"), typed, pre("tu_1"), post("tu_1")], null],
  // AskUserQuestion is concurrency-safe (Claude Code 2.1.327).
  ["a question beside a Read that finished", [ask("tu_ask"), pre("tu_read", "Read"), post("tu_read")], "tu_ask"],
  // Rejecting a plan with feedback logs no PostToolUse.
  ["none for a plan once a newer call opened", [plan, pre("r1", "Read"), post("r1")], null],
  ["none for a call that failed before that plan", [pre("b0"), plan, pre("r1", "Read"), post("r1")], null],
  ["a subagent's question from before that plan", [ask("q1", sub), pre("b0"), plan, pre("r1", "Read"), post("r1")], "q1"],
  ["a plan, through a subagent's calls", [plan, pre("r1", "Read", sub), post("r1", sub)], "p1"],
])("pendingToolCall: %s", (_name, log, toolUseId) => {
  writeSession("s", log);
  expect(pendingToolCall("s")?.toolUseId ?? null).toBe(toolUseId);
});

test("sessionPendingToolCall: a parked job's open question is the listed parent's, its own call first", () => {
  writeLog("job-1", [ev({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "q_job" }, "x")]);
  const parked = new Map([["parent-1", "job-1"]]);
  expect(pendingToolCall("parent-1")).toBeNull();
  expect(sessionPendingToolCall("parent-1", parked)?.toolUseId).toBe("q_job");
  writeLog("parent-1", [ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_own" }, "x")]);
  expect(sessionPendingToolCall("parent-1", parked)?.toolUseId).toBe("tu_own");
  expect(sessionPendingToolCall("other", parked)).toBeNull();
});

test("pendingToolCall: a question denied from the hook is closed by the close it logs", () => {
  // A hook deny ("Chat about this") fires no PostToolUse, so the question hook logs one.
  const held = (session_id: string) => ({ ...ev(ask("tu_ask"), "x"), session_id });
  writeLog("s", [held("s")]);
  logQuestionClosed(held("s"));
  expect(pendingToolCall("s")).toBeNull();
  // The close never creates a log: that would opt the session into event-sourced status.
  logQuestionClosed(held("no-log"));
  expect(existsSync(eventLogPath("no-log"))).toBe(false);
  // Just rotated: the open question sits in `.old`, with no current file yet.
  writeLog("rotated", [held("rotated")]);
  renameSync(eventLogPath("rotated"), `${eventLogPath("rotated")}.old`);
  logQuestionClosed(held("rotated"));
  expect(pendingToolCall("rotated")).toBeNull();
});

test("pendingToolCall: a question or plan whose result is in the transcript is over, with no hook event for it", () => {
  // "Chat about this" at the picker, or an Escape there: Claude writes the call and its
  // rejected result to the transcript, and logs nothing.
  const id = "sess-declined";
  const transcript = `${EVENTS_DIR}/declined-transcript.jsonl`;
  const pre = (tool_name: string, tool_use_id: string, more = {}) =>
    ev({ hook_event_name: "PreToolUse", tool_name, tool_use_id, transcript_path: transcript, logged_at: 1_795_000_000, ...more }, "x");
  const at = (s: number) => new Date((1_795_000_000 + s) * 1000).toISOString();
  const result = (tool_use_id: string, timestamp: string) =>
    JSON.stringify({
      type: "user",
      timestamp,
      message: { content: [{ type: "tool_result", tool_use_id, is_error: true, content: "no" }] },
    });
  const older = JSON.stringify({ type: "user", timestamp: at(-60), message: { content: "ask me" } });
  for (const name of ["AskUserQuestion", "ExitPlanMode"]) {
    writeLog(id, [pre("Read", "tu_beside"), pre(name, "tu_ask")]);
    writeFileSync(transcript, older + "\n");
    expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
    writeFileSync(transcript, [older, result("tu_other", at(5))].join("\n") + "\n");
    expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
    // Its turn stopped with it, so a call it ran beside is over too.
    writeFileSync(transcript, [older, result("tu_ask", at(9)), JSON.stringify({ type: "system", timestamp: at(9) })].join("\n") + "\n");
    expect(pendingToolCall(id)).toBeNull();
  }
  // No transcript to read: still waiting.
  rmSync(transcript);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
});

test("pendingToolCall carries what the card shows: the tool's input, or every question", () => {
  writeLog("s", [ev(pre("tu_1", "Bash", { tool_input: { command: "ls", description: "list" } }), "x")]);
  expect(pendingToolCall("s")).toEqual({ name: "Bash", toolUseId: "tu_1", command: "ls", description: "list" });
  writeLog("s", [ev(pre("tu_1", "Edit", { tool_input: { file_path: "/a" } }), "x")]);
  expect(pendingToolCall("s")).toMatchObject({ filePath: "/a" });
  writeLog("s", [ev(pre("tu_1", "Grep", { tool_input: { pattern: "TODO" } }), "x")]);
  expect(pendingToolCall("s")).toMatchObject({ pattern: "TODO" });

  writeLog("s", [parseHookEvent(fixture("hooks/pretooluse-askuserquestion.json"))!]);
  const fruit = pendingToolCall("s");
  expect(fruit?.question).toMatchObject({
    question: "Pick a fruit",
    header: "Fruit",
    multiSelect: false,
    options: [{ label: "Apple" }, { label: "Banana" }, { label: "Cherry" }],
    toolUseId: "toolu_017qQwTYpzg8d65MoEjqtPj8",
  });

  const questions = [
    { question: "Pick a fruit", header: "Fruit", multiSelect: false, options: [{ label: "Apple" }] },
    { question: "Pick colors", header: "Color", multiSelect: true, options: [{ label: "Red" }, { label: "Green" }] },
  ];
  writeLog("s", [ev(ask("tu_multi", { tool_input: { questions } }), "x")]);
  const both = pendingToolCall("s");
  expect(both?.questions).toMatchObject(questions.map((q) => ({ ...q, toolUseId: "tu_multi" })));
  expect(both?.question).toEqual(both!.questions![0]);
});

test("pendingToolCall: a call that waits on the user carries when its PreToolUse was logged, epoch ms; others don't", () => {
  writeLog("s", [ev({ ...plan, logged_at: 1_000 }, "x")]);
  expect(pendingToolCall("s")).toMatchObject({ name: "ExitPlanMode", waitingSince: 1_000_000 });
  writeLog("s", [ev({ ...pre("b1"), logged_at: 1_000 }, "x")]);
  expect(pendingToolCall("s")?.waitingSince).toBeUndefined();
});

const compacting = { hook_event_name: "PreCompact" } as const;

test.each<[string, Log, { since?: number } | null]>([
  ["a manual one from idle", [typed, stop, compacting], {}],
  ["dated by its logged line", [stop, { ...compacting, logged_at: 1_795_000_000 }], { since: 1_795_000_000_000 }],
  ["over at PostCompact", [typed, stop, compacting, { hook_event_name: "PostCompact" }], null],
  ["an automatic one mid-turn", [typed, post("t1"), compacting], {}],
  // A failed or killed compaction fires no PostCompact.
  ["over at the turn's next event", [typed, post("t1"), compacting, post("t2")], null],
  ["through a background agent's events", [stop, compacting, { hook_event_name: "SubagentStop", ...sub }, post("t", sub)], {}],
  ["not for a background agent's own", [stop, { ...compacting, ...sub }], null],
  ["none in the log", [stop], null],
])("compactionInFlight: %s", (_name, log, compaction) => {
  writeSession("s", log);
  expect(compactionInFlight("s")).toEqual(compaction);
});

// logged_at first, where event.sh stamps it: typedPromptAfter's regex reads it there.
const stamped = (at: number, e: Omit<HookEvent, "session_id"> & { tool_response?: string }): HookEvent => ({
  logged_at: at,
  session_id: "tp",
  ...e,
});

test("typedPromptAfter: the newest typed prompt after the anchor, skipping task notifications and subagent hand-backs", () => {
  writeLog("tp", [
    stamped(100, { hook_event_name: "UserPromptSubmit", prompt: "old ask" }),
    stamped(200, stop),
    stamped(300, { hook_event_name: "UserPromptSubmit", prompt: "new ask" }),
    stamped(310, { hook_event_name: "PostToolUse", tool_response: "x".repeat(10_000) }),
    stamped(315, { hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "UserPromptSubmit" } }),
    stamped(320, { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>b1</task-id>" }),
    stamped(330, { hook_event_name: "UserPromptSubmit", prompt: '<agent-message from="a1">\nreport' }),
  ]);
  expect(typedPromptAfter("tp", 150_000)).toBe(300_000);
  expect(typedPromptAfter("tp", 305_000)).toBeNull();
  // The logger keeps the payload's spacing.
  writeFileSync(eventLogPath("tp"), '{"logged_at":300, "hook_event_name": "UserPromptSubmit", "session_id": "tp", "prompt": "ask"}\n');
  expect(typedPromptAfter("tp", 200_000)).toBe(300_000);
});
