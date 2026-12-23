/**
 * I/O coverage for the hook event-log reader. The pure edge truth-table is
 * pinned in `event-status.test.ts`; this file pins the fs-touching paths that were
 * only ever checked by hand: the missed-edge backstop (transcript pairing + mtime
 * quiet), append-order/corruption tolerance in `readEvents`, and the
 * pending-tool-call sourcing/closing logic.
 *
 * `./../../test/helpers/home` MUST stay the first import — it redirects $HOME to a
 * temp dir before `hook-events` → `config` freezes `EVENTS_DIR`.
 */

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
import type { HookEvent } from "../types";

beforeEach(() => {
  rmSync(EVENTS_DIR, { recursive: true, force: true });
  mkdirSync(EVENTS_DIR, { recursive: true });
});

/** Write `events` to a session log, one JSON object per line (append order). */
function writeLog(sessionId: string, events: HookEvent[]): void {
  writeFileSync(eventLogPath(sessionId), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function ev(partial: Partial<HookEvent> & { hook_event_name: HookEvent["hook_event_name"] }, transcript: string): HookEvent {
  return { session_id: "s", cwd: "/tmp", transcript_path: transcript, ...partial };
}

// --- contextWindowSize (the window Claude Code reports on tool/Stop events) ---------

test("contextWindowSize: the newest main-thread event's size; a subagent's is skipped", () => {
  // logged_at: event.sh stamps every line Claude Code's input produces.
  const cw = (n: number) => ({ logged_at: 1, context_window: { context_window_size: n } });
  writeLog("w", [
    ev({ hook_event_name: "PreToolUse", ...cw(1_000_000) }, "/t"),
    ev({ hook_event_name: "Stop", ...cw(200_000) }, "/t"),
    ev({ hook_event_name: "SubagentStop", agent_id: "a1", ...cw(1_000_000) }, "/t"),
    ev({ hook_event_name: "UserPromptSubmit", prompt: "next" }, "/t"),
  ]);
  expect(contextWindowSize("w")).toBe(200_000);
});

test("contextWindowSize: null once the newest tool or Stop event comes without it, so the statusline takes over", () => {
  writeLog("dropped", [
    ev({ hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 1_000_000 } }, "/t"),
    ev({ hook_event_name: "Stop", logged_at: 2 }, "/t"),
  ]);
  expect(contextWindowSize("dropped")).toBeNull();
});

test("contextWindowSize: the PostToolUse claude0 appends itself (logQuestionClosed) doesn't count as Claude Code dropping it", () => {
  writeLog("q", [ev({ hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 1_000_000 } }, "/t")]);
  logQuestionClosed(ev({ hook_event_name: "PreToolUse", session_id: "q", tool_name: "AskUserQuestion", tool_use_id: "tu1" }, "/t"));
  expect(contextWindowSize("q")).toBe(1_000_000);
});

test("contextWindowSize: found in the rotated half; null with no log or no event carrying it", () => {
  writeFileSync(
    `${eventLogPath("r")}.old`,
    JSON.stringify(ev({ hook_event_name: "Stop", logged_at: 1, context_window: { context_window_size: 1_000_000 } }, "/t")) + "\n",
  );
  writeLog("r", [ev({ hook_event_name: "UserPromptSubmit", prompt: "hi" }, "/t")]);
  expect(contextWindowSize("r")).toBe(1_000_000);
  writeLog("none", [ev({ hook_event_name: "Notification" }, "/t")]);
  expect(contextWindowSize("none")).toBeNull();
  expect(contextWindowSize("missing")).toBeNull();
});

test("stopCarriesContextWindow: reads a Stop logged with spaced JSON, as the logger keeps payload spacing", () => {
  const spaced = (o: object) => JSON.stringify(o, null, 1).replace(/\n/g, " ");
  expect(stopCarriesContextWindow(spaced({ session_id: "s", hook_event_name: "Stop" }))).toBe(false);
  expect(
    stopCarriesContextWindow(spaced({ session_id: "s", hook_event_name: "Stop", context_window: { context_window_size: 200_000 } })),
  ).toBe(true);
  expect(stopCarriesContextWindow(spaced({ hook_event_name: "UserPromptSubmit" }))).toBeNull();
});

// --- eventSourcedStatus (pure edges: status = newest determining edge) ---------

test("open PreToolUse → running", async () => {
  const id = "sess-running";
  writeLog(id, [
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1" }, "x"),
  ]);
  expect(await eventSourcedStatus(id)).toBe("running");
});

test("a stale dangling tool from a prior turn does NOT demote a fresh running turn", async () => {
  // A dropped PostToolUse leaves an open PreToolUse; a new turn then starts
  // (UserPromptSubmit). The old pairing/timeout backstop read this as `ready` and
  // re-fired a spurious turnComplete every cycle (the cos-l2 ⚡ bug). Pure edges
  // keep it `running` — status is whatever the newest edge says.
  const id = "sess-stale-dangling";
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_old" }, "x"), // never closed
    ev({ hook_event_name: "Stop" }, "x"),
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
  ]);
  expect(await eventSourcedStatus(id)).toBe("running");
});

test("Stop edge → ready; no event log → null", async () => {
  const id = "sess-stop";
  writeLog(id, [ev({ hook_event_name: "Stop" }, "x")]);
  expect(await eventSourcedStatus(id)).toBe("ready");
  expect(await eventSourcedStatus("nonexistent-session")).toBeNull();
});

test("pending AskUserQuestion → waiting", async () => {
  const id = "sess-ask-waiting";
  writeLog(id, [
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
    ev({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "tu_q" }, "x"),
  ]);
  expect(await eventSourcedStatus(id)).toBe("waiting");
});

// --- readEvents ----------------------------------------------------------------

test("readEvents preserves append order", () => {
  const id = "sess-order";
  writeLog(id, [
    ev({ hook_event_name: "SessionStart" }, "x"),
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
    ev({ hook_event_name: "Stop" }, "x"),
  ]);
  expect(readEvents(id).map((e) => e.hook_event_name)).toEqual(["SessionStart", "UserPromptSubmit", "Stop"]);
});

test("readEvents skips a corrupt/half-written line, keeps the rest", () => {
  const id = "sess-corrupt";
  writeFileSync(
    eventLogPath(id),
    [
      JSON.stringify(ev({ hook_event_name: "SessionStart" }, "x")),
      '{"hook_event_name":"PreToolUse", "tool_n', // torn mid-write
      JSON.stringify(ev({ hook_event_name: "Stop" }, "x")),
    ].join("\n") + "\n",
  );
  expect(readEvents(id).map((e) => e.hook_event_name)).toEqual(["SessionStart", "Stop"]);
});

test("readEvents returns [] when no log exists", () => {
  expect(readEvents("never-existed")).toEqual([]);
});

// --- eventsNewestFirst ---------------------------------------------------------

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

test("eventsNewestFirst yields nothing when no log exists", () => {
  expect([...eventsNewestFirst("never-existed")]).toEqual([]);
});

test("eventSourcedStatus: a log of only non-determining edges is idle, not null", async () => {
  const id = "sess-nondetermining";
  writeLog(id, [ev({ hook_event_name: "SubagentStop" }, "x")]);
  expect(await eventSourcedStatus(id)).toBe("idle");
});

test("pendingToolCall: the turn's Stop in the current half hides an open PreToolUse in .old", () => {
  const id = "sess-rotated-stop";
  writeFileSync(
    `${eventLogPath(id)}.old`,
    JSON.stringify(ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_old" }, "x")) + "\n",
  );
  writeLog(id, [ev({ hook_event_name: "Stop" }, "x")]);
  expect(pendingToolCall(id)).toBeNull();
});

test("pendingToolCall: an open PreToolUse in .old with no Stop since is still pending", () => {
  const id = "sess-rotated-open";
  writeFileSync(
    `${eventLogPath(id)}.old`,
    JSON.stringify(ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_open" }, "x")) + "\n",
  );
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tu_done" }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "tu_done" }, "x"),
  ]);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_open");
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

test("pendingToolCall: a plan rejected with feedback (no PostToolUse) is over once a newer main-thread call opens", () => {
  const id = "sess-plan-rejected";
  const plan = ev({ hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_use_id: "p1" }, "x");
  const read = ev({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "r1" }, "x");
  const readDone = ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "r1" }, "x");
  writeLog(id, [plan, read, readDone]);
  expect(pendingToolCall(id)).toBeNull();
  // Older than the plan is older than the block it held: a failed call there stays over too.
  const failed = ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "b0" }, "x");
  writeLog(id, [failed, plan, read, readDone]);
  expect(pendingToolCall(id)).toBeNull();
  // A subagent's held question from before the plan is still open.
  const ask = ev({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "q1", agent_id: "sub" }, "x");
  writeLog(id, [ask, failed, plan, read, readDone]);
  expect(pendingToolCall(id)?.toolUseId).toBe("q1");
  // A subagent's call doesn't end the main thread's open plan.
  writeLog(id, [plan, { ...read, agent_id: "sub" }, { ...readDone, agent_id: "sub" }]);
  expect(pendingToolCall(id)?.toolUseId).toBe("p1");
});

// --- pendingToolCall -----------------------------------------------------------

test("pendingToolCall sources the last OPEN PreToolUse (A3)", () => {
  const id = "sess-pending";
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tu_old", tool_input: { file_path: "/a" } }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "tu_old" }, "x"),
    ev(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_new", tool_input: { command: "ls", description: "list" } },
      "x",
    ),
  ]);
  const call = pendingToolCall(id);
  expect(call).not.toBeNull();
  expect(call!.name).toBe("Bash");
  expect(call!.toolUseId).toBe("tu_new");
  expect(call!.command).toBe("ls");
  expect(call!.description).toBe("list");
});

test("pendingToolCall returns null when the PreToolUse is closed by PostToolUse", () => {
  const id = "sess-closed";
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1", tool_input: { command: "ls" } }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "tu_1" }, "x"),
  ]);
  expect(pendingToolCall(id)).toBeNull();
});

test("pendingToolCall: an open PreToolUse before the last Stop is stale → null", () => {
  // A dropped PostToolUse (e.g. a Bash that spawned a detached process holding the
  // hook's pipe) leaves a PreToolUse open; the turn then ends with Stop. That tool is
  // NOT still running — without this guard the bridge showed a phantom "running — Bash".
  const id = "sess-stale-pre";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "tu_dangling",
        tool_input: { command: "caffeinate claude0 bridge" },
      },
      "x",
    ),
    ev({ hook_event_name: "Stop" }, "x"),
  ]);
  expect(pendingToolCall(id)).toBeNull();
});

test("pendingToolCall: a fresh PreToolUse after the last Stop is live → returned", () => {
  // A stale dangling tool from a prior turn must not mask a genuinely in-flight tool
  // opened in the current (post-Stop) turn.
  const id = "sess-fresh-after-stop";
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tu_stale", tool_input: { file_path: "/a" } }, "x"),
    ev({ hook_event_name: "Stop" }, "x"),
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_live", tool_input: { command: "ls" } }, "x"),
  ]);
  const call = pendingToolCall(id);
  expect(call?.name).toBe("Bash");
  expect(call?.toolUseId).toBe("tu_live");
});

test("pendingToolCall: a subagent's open tool doesn't shadow the main thread's held question", () => {
  // Subagents log into their parent's session log (tagged `agent_id`); background agents
  // keep opening tools while the main thread is blocked on AskUserQuestion.
  const id = "sess-subagent-shadow";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "tu_ask",
        tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
      },
      "x",
    ),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_sub", agent_id: "a1", tool_input: { command: "ls" } }, "x"),
  ]);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
});

test("pendingToolCall: a question denied from the hook is closed by the close it logs", () => {
  // A hook deny ("Chat about this") fires no PostToolUse, so the question hook logs one.
  const id = "sess-denied-ask";
  const ask = ev(
    {
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_use_id: "tu_ask",
      tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
    },
    "x",
  );
  writeLog(id, [ask]);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
  logQuestionClosed({ ...ask, session_id: id });
  expect(pendingToolCall(id)).toBeNull();
  // No log, no opt-in: the close never creates one (event-sourced status is opt-in by presence).
  logQuestionClosed({ ...ask, session_id: "sess-no-log" });
  expect(existsSync(eventLogPath("sess-no-log"))).toBe(false);
  // Just rotated: the open question sits in `.old` and there is no current file yet.
  const rotated = "sess-rotated";
  writeLog(rotated, [ask]);
  renameSync(eventLogPath(rotated), `${eventLogPath(rotated)}.old`);
  logQuestionClosed({ ...ask, session_id: rotated });
  expect(pendingToolCall(rotated)).toBeNull();
});

test("pendingToolCall: a question dismissed with Escape is over once the next turn starts", () => {
  // Escape at the picker logs no PostToolUse and no Stop; the next prompt's
  // UserPromptSubmit is the first sign the question's turn ended.
  const id = "sess-escaped-ask";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "tu_ask",
        tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
      },
      "x",
    ),
    ev({ hook_event_name: "UserPromptSubmit", prompt: "never mind, do X", prompt_id: "p2" }, "x"),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1", tool_input: { command: "ls" } }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "tu_1" }, "x"),
  ]);
  expect(pendingToolCall(id)).toBeNull();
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

test("pendingToolCall: a held question batched with a tool that finished stays pending", () => {
  // AskUserQuestion is concurrency-safe (Claude Code 2.1.327), so it can run beside a Read.
  const id = "sess-batched-ask";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "tu_ask",
        tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
      },
      "x",
    ),
    ev({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tu_read", tool_input: { file_path: "/a" } }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "tu_read" }, "x"),
  ]);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_ask");
});

test("pendingToolCall: a subagent's open tool alone is not the session's pending call", () => {
  const id = "sess-subagent-only";
  writeLog(id, [
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_sub", agent_id: "a1", tool_input: { command: "ls" } }, "x"),
  ]);
  expect(pendingToolCall(id)).toBeNull();
});

test("pendingToolCall: a subagent's AskUserQuestion is still surfaced (the question hook holds it too)", () => {
  const id = "sess-subagent-ask";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "tu_sub_ask",
        agent_id: "a1",
        tool_input: { questions: [{ question: "Q?", header: "H", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] },
      },
      "x",
    ),
  ]);
  expect(pendingToolCall(id)?.toolUseId).toBe("tu_sub_ask");
});

test("pendingToolCall maps AskUserQuestion questions[0] → structured options", () => {
  const id = "sess-ask";
  const ask = parseHookEvent(fixture("hooks/pretooluse-askuserquestion.json"))!;
  writeLog(id, [ask]);
  const call = pendingToolCall(id);
  expect(call?.name).toBe("AskUserQuestion");
  expect(call?.question).toBeDefined();
  expect(call!.question!.question).toBe("Pick a fruit");
  expect(call!.question!.header).toBe("Fruit");
  expect(call!.question!.multiSelect).toBe(false);
  expect(call!.question!.options.map((o) => o.label)).toEqual(["Apple", "Banana", "Cherry"]);
  expect(call!.question!.toolUseId).toBe("toolu_017qQwTYpzg8d65MoEjqtPj8");
});

test("pendingToolCall parses ALL questions of a multi-question AskUserQuestion", () => {
  const id = "sess-ask-multi";
  writeLog(id, [
    ev(
      {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "tu_multi",
        tool_input: {
          questions: [
            { question: "Pick a fruit", header: "Fruit", multiSelect: false, options: [{ label: "Apple" }, { label: "Banana" }] },
            {
              question: "Pick colors",
              header: "Color",
              multiSelect: true,
              options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }],
            },
          ],
        },
      },
      "x",
    ),
  ]);
  const call = pendingToolCall(id);
  expect(call?.questions).toBeDefined();
  expect(call!.questions!.length).toBe(2);
  // Singular `question` stays = questions[0] for the unchanged display consumers.
  expect(call!.question).toEqual(call!.questions![0]);
  expect(call!.questions![1]!.header).toBe("Color");
  expect(call!.questions![1]!.multiSelect).toBe(true);
  expect(call!.questions![1]!.options.map((o) => o.label)).toEqual(["Red", "Green", "Blue"]);
  expect(call!.questions![1]!.toolUseId).toBe("tu_multi");
});

// --- compactionInFlight (PreCompact is the newest main-thread edge) ---------------

test("compactionInFlight: a manual /compact from idle is in flight until PostCompact", () => {
  const id = "sess-compact";
  const before = [ev({ hook_event_name: "UserPromptSubmit" }, "x"), ev({ hook_event_name: "Stop" }, "x")];
  writeLog(id, [...before, ev({ hook_event_name: "PreCompact" }, "x")]);
  expect(compactionInFlight(id)).not.toBeNull();
  writeLog(id, [...before, ev({ hook_event_name: "PreCompact" }, "x"), ev({ hook_event_name: "PostCompact" }, "x")]);
  expect(compactionInFlight(id)).toBeNull();
});

test("compactionInFlight: an auto-compaction mid-turn counts; the turn's next edge ends it", () => {
  const id = "sess-autocompact";
  const turn = [
    ev({ hook_event_name: "UserPromptSubmit" }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1" }, "x"),
  ];
  writeLog(id, [...turn, ev({ hook_event_name: "PreCompact" }, "x")]);
  expect(compactionInFlight(id)).not.toBeNull();
  // a PostCompact lost (failed/killed compaction) — the next main-thread edge still ends it
  writeLog(id, [
    ...turn,
    ev({ hook_event_name: "PreCompact" }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t2" }, "x"),
  ]);
  expect(compactionInFlight(id)).toBeNull();
});

test("compactionInFlight: a background agent's edges during a compaction don't end it, and its own PreCompact doesn't start one", () => {
  const id = "sess-compact-agents";
  writeLog(id, [
    ev({ hook_event_name: "Stop" }, "x"),
    ev({ hook_event_name: "PreCompact" }, "x"),
    ev({ hook_event_name: "SubagentStop", agent_id: "a1" }, "x"),
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t", agent_id: "a1" }, "x"),
  ]);
  expect(compactionInFlight(id)).not.toBeNull();
  writeLog(id, [ev({ hook_event_name: "Stop" }, "x"), ev({ hook_event_name: "PreCompact", agent_id: "a1" }, "x")]);
  expect(compactionInFlight(id)).toBeNull();
});

test("compactionInFlight: no log, or no compaction in it → null", () => {
  expect(compactionInFlight("sess-none")).toBeNull();
  writeLog("sess-plain", [ev({ hook_event_name: "Stop" }, "x")]);
  expect(compactionInFlight("sess-plain")).toBeNull();
});

test("compactionInFlight: since is when the PreCompact was logged; absent on an unstamped line", () => {
  const id = "sess-compact-since";
  writeLog(id, [ev({ hook_event_name: "Stop" }, "x"), ev({ hook_event_name: "PreCompact", logged_at: 1_795_000_000 }, "x")]);
  expect(compactionInFlight(id)).toEqual({ since: 1_795_000_000_000 });
  writeLog(id, [ev({ hook_event_name: "Stop" }, "x"), ev({ hook_event_name: "PreCompact" }, "x")]);
  expect(compactionInFlight(id)).toEqual({});
});

// logged_at leads each line, as event.sh stamps it into the object's first brace
const stamped = (at: number, e: Omit<HookEvent, "session_id"> & { tool_response?: string }): HookEvent => ({
  logged_at: at,
  session_id: "tp",
  ...e,
});

test("typedPromptAfter: the newest typed prompt after the anchor, skipping task notifications and subagent hand-backs", () => {
  writeLog("tp", [
    stamped(100, { hook_event_name: "UserPromptSubmit", prompt: "old ask" }),
    stamped(200, { hook_event_name: "Stop" }),
    stamped(300, { hook_event_name: "UserPromptSubmit", prompt: "new ask" }),
    stamped(310, { hook_event_name: "PostToolUse", tool_response: "x".repeat(10_000) }),
    stamped(320, { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<task-id>b1</task-id>" }),
    stamped(330, { hook_event_name: "UserPromptSubmit", prompt: '<agent-message from="a1">\nreport' }),
  ]);
  expect(typedPromptAfter("tp", 150_000)).toBe(300_000);
  // nothing typed after the anchor: the walk stops at older lines instead of returning "old ask"
  expect(typedPromptAfter("tp", 305_000)).toBeNull();
  expect(typedPromptAfter("none", 0)).toBeNull();
});

test("pendingToolCall: a call that waits on the user carries when its PreToolUse was logged, epoch ms; others don't", () => {
  const id = "sess-since";
  writeLog(id, [ev({ logged_at: 1_000, hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_use_id: "p1" }, "x")]);
  expect(pendingToolCall(id)).toMatchObject({ name: "ExitPlanMode", waitingSince: 1_000_000 });
  writeLog(id, [ev({ logged_at: 1_000, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "b1" }, "x")]);
  expect(pendingToolCall(id)?.waitingSince).toBeUndefined();
});
