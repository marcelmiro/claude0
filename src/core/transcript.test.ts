/**
 * Transcript parsing (resolved history only).
 *
 * This file pins transcript.ts's contract:
 *
 *   parseTranscript(raw: string | string[]): TranscriptTurn[]   // ordered conversational turns
 *   lastAssistantMessage(turns: TranscriptTurn[]): string | undefined
 *
 * A TranscriptTurn is { role: "user" | "assistant", content: TranscriptBlock[] }
 * where each block carries its `type` plus the block-specific fields below.
 *
 * SCOPE (test/fixtures/SCHEMA.md, A3): pending interactions are NOT in the transcript — a tool awaiting
 * approval or an unanswered question has no record until resolved. Pending
 * `{pending, tool, input}` / pending-question data is sourced from the PreToolUse
 * hook's event log (`hook-events.ts`), not here. This file covers resolved history only.
 */

import { describe, test, expect } from "bun:test";
import { parseTranscript, parseActiveBranch, lastAssistantMessage, recordProse } from "./transcript";
import type { TranscriptBlock, TranscriptTurn } from "../types";
import { fixture } from "../../test/helpers/fixture";
import { parseRecord } from "./claude-formats";
import { rawQuestions } from "./jsonl-reader";
import type { RecordContent, TranscriptRecord } from "../types";

const approved = fixture("transcripts/approved-tool.jsonl");
const askUserQuestion = fixture("transcripts/askuserquestion.jsonl");

function blocks(turns: TranscriptTurn[]): TranscriptBlock[] {
  return turns.flatMap((t) => t.content);
}

test("parses ordered turns from user/assistant records, ignoring meta types", () => {
  const turns = parseTranscript(approved);
  // mode / permission-mode / last-prompt / ai-title / system records are dropped.
  expect(turns.map((t) => t.role)).toEqual([
    "user", // the prompt
    "assistant", // "I'll run that command."
    "assistant", // tool_use
    "user", // tool_result
    "assistant", // "Done. Created ..."
  ]);
});

test("surfaces text/thinking/tool_use/tool_result blocks via message.content[]", () => {
  const all = blocks(parseTranscript(approved));
  const types = new Set(all.map((b) => b.type));
  expect(types.has("text")).toBe(true);
  expect(types.has("tool_use")).toBe(true);
  expect(types.has("tool_result")).toBe(true);
});

test("a resolved tool surfaces as a tool_use/tool_result pair matched by tool_use_id", () => {
  const all = blocks(parseTranscript(approved));
  const toolUse = all.find((b) => b.type === "tool_use");
  const toolResult = all.find((b) => b.type === "tool_result");
  expect(toolUse?.id).toBe("toolu_01LqXQE97KmTJoTDuPPqkBLA");
  expect(toolResult?.tool_use_id).toBe(toolUse?.id);
});

test("AskUserQuestion tool_use.input surfaces as { questions: [...] } (plural, A4)", () => {
  const all = blocks(parseTranscript(askUserQuestion));
  const ask = all.find((b): b is Extract<TranscriptBlock, { type: "tool_use" }> => b.type === "tool_use" && b.name === "AskUserQuestion");
  const questions = rawQuestions(ask?.input?.questions);
  expect(Array.isArray(questions)).toBe(true);
  const q = questions![0]!;
  expect(typeof q.question).toBe("string");
  expect(typeof q.header).toBe("string");
  expect(typeof q.multiSelect).toBe("boolean");
  expect(typeof q.options?.[0]?.label).toBe("string");
  expect(typeof q.options?.[0]?.description).toBe("string");
});

test("propagates is_error from a tool_result block (denial/error styling hook)", () => {
  const raw =
    '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_x","is_error":true,"content":"rejected"}]}}';
  const all = blocks(parseTranscript(raw));
  const result = all.find((b) => b.type === "tool_result");
  expect(result?.type === "tool_result" && result.is_error).toBe(true);
});

test("image block parses to a byte-free marker (drops the base64 source)", () => {
  const raw =
    '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Image #1] look"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAAconst-big-base64"}}]}}';
  const all = blocks(parseTranscript(raw));
  const img = all.find((b) => b.type === "image");
  expect(img).toEqual({ type: "image" }); // no `source`/`data`, and no uuid → no ref
  expect(JSON.stringify(parseTranscript(raw))).not.toContain("base64");
  const withUuid = raw.replace('{"type":"user",', '{"type":"user","uuid":"u-1",');
  expect(blocks(parseTranscript(withUuid)).find((b) => b.type === "image")).toEqual({ type: "image", ref: "u-1/1" });
});

test("tolerates a truncated last line and unknown keys", () => {
  const truncated = approved + '\n{"type":"assistant","message":{"role":"assista';
  expect(() => parseTranscript(truncated)).not.toThrow();
  // The valid turns are still recovered intact.
  expect(parseTranscript(truncated).map((t) => t.role)).toEqual(parseTranscript(approved).map((t) => t.role));
});

test("slash-command runner records become command turns; output/caveat stay dropped", () => {
  const raw = [
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>Caveat: ...</local-command-caveat>"}}',
    '{"type":"user","message":{"role":"user","content":"<command-name>/compact</command-name>\\n  <command-message>compact</command-message>\\n  <command-args></command-args>"}}',
    '{"type":"system","subtype":"local_command","content":"<local-command-stdout></local-command-stdout>"}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Compacted."}]}}',
  ].join("\n");
  const turns = parseTranscript(raw);
  // The runner record surfaces as a command turn (empty content, label on `command`) —
  // the terminal echoes the command line, and dropping it made a phone-sent command look lost.
  expect(turns).toEqual([
    { role: "user", content: [], command: "/compact" },
    { role: "assistant", content: [{ type: "text", text: "Compacted." }] },
  ]);
  expect(lastAssistantMessage(turns)).toBe("Compacted.");
});

test("command turn label includes the args", () => {
  const raw =
    '{"type":"user","message":{"role":"user","content":"<command-name>/pr-triage</command-name>\\n<command-message>pr-triage</command-message>\\n<command-args>fix the review</command-args>"}}';
  expect(parseTranscript(raw)).toEqual([{ role: "user", content: [], command: "/pr-triage fix the review" }]);
});

test("prose that quotes a <command-name> tag stays prose", () => {
  const raw = [
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"It was recorded as `<command-name>/x:retro</command-name>`."}]}}',
    '{"type":"user","message":{"role":"user","content":"why is `<command-name>/x:retro</command-name>` here?"}}',
  ].join("\n");
  expect(parseTranscript(raw)).toEqual([
    { role: "assistant", content: [{ type: "text", text: "It was recorded as `<command-name>/x:retro</command-name>`." }] },
    { role: "user", content: [{ type: "text", text: "why is `<command-name>/x:retro</command-name>` here?" }] },
  ]);
});

test("a bare slash-command prompt record is a command turn; a path-led prompt stays text", () => {
  // A queued /compact dequeued at turn end is written as its bare text first (no
  // <command-name>), and stays the thread's last turn for the whole compaction.
  const raw = [
    '{"type":"user","message":{"role":"user","content":"/compact"}}',
    '{"type":"user","message":{"role":"user","content":"/loop 10m /pr-triage"}}',
    '{"type":"user","message":{"role":"user","content":"/tmp/x is broken"}}',
  ].join("\n");
  expect(parseTranscript(raw)).toEqual([
    { role: "user", content: [], command: "/compact" },
    { role: "user", content: [], command: "/loop 10m /pr-triage" },
    { role: "user", content: [{ type: "text", text: "/tmp/x is broken" }] },
  ]);
});

test("a pasted prompt renders as its text, without Claude's pasted_content wrapper", () => {
  // Shape observed in Claude Code 2.1.330: a long paste (portkey's sends go through tmux
  // paste) is recorded wrapped, with the same id on both tags.
  const raw = [
    '{"type":"user","message":{"role":"user","content":"\\n\\n<pasted_content id=\\"07a9\\">\\nline one\\n\\nline two\\n</pasted_content id=\\"07a9\\">\\n"}}',
    '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"see this:\\n\\n<pasted_content id=\\"ab12\\">\\npasted\\n</pasted_content id=\\"ab12\\">\\n"}]}}',
  ].join("\n");
  expect(parseTranscript(raw)).toEqual([
    { role: "user", content: [{ type: "text", text: "line one\n\nline two" }] },
    { role: "user", content: [{ type: "text", text: "see this:\n\npasted" }] },
  ]);
});

test("drops isMeta user records (e.g. skill base-directory injection)", () => {
  const raw = [
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"Base directory for this skill: /x\\n\\n# Skill"}}',
    '{"type":"user","message":{"role":"user","content":"real prompt"}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}',
  ].join("\n");
  const turns = parseTranscript(raw);
  expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
  expect(JSON.stringify(turns)).not.toContain("Base directory");
});

// --- "No response requested." sentinel: suppressed in both its forms ---

test("drops the 'No response requested.' sentinel (synthetic closure and real model reply)", () => {
  const raw = [
    // Harness-written synthetic closure of a dangling user leaf (seen on resume).
    '{"type":"assistant","message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}',
    // Genuine model turn replying with the same sentinel (seen after a `!` command).
    '{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-8","content":[{"type":"text","text":"No response requested."}]}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"A real reply."}]}}',
  ].join("\n");
  expect(parseTranscript(raw)).toEqual([{ role: "assistant", content: [{ type: "text", text: "A real reply." }] }]);
});

// --- `!cmd` bash passthrough: input + output records fold into one bash turn ---

const bashInput = '{"type":"user","message":{"role":"user","content":"<bash-input>git status</bash-input>"}}';
const bashOutput =
  '{"type":"user","message":{"role":"user","content":"<bash-stdout>On branch main\\nnothing to commit</bash-stdout><bash-stderr></bash-stderr>"}}';

test("bash input + output records fold into one bash turn", () => {
  const raw = [
    bashInput,
    bashOutput,
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Clean tree."}]}}',
  ].join("\n");
  expect(parseTranscript(raw)).toEqual([
    {
      role: "user",
      content: [],
      bash: { command: "git status", stdout: "On branch main\nnothing to commit", stderr: "" },
    },
    { role: "assistant", content: [{ type: "text", text: "Clean tree." }] },
  ]);
});

test("bash output tags extract independently (stderr-only, missing tags tolerated)", () => {
  const raw = [bashInput, '{"type":"user","message":{"role":"user","content":"<bash-stderr>boom</bash-stderr>"}}'].join("\n");
  expect(parseTranscript(raw)[0]!.bash).toEqual({ command: "git status", stdout: "", stderr: "boom" });
});

test("orphan bash output is dropped; input-only keeps empty output", () => {
  // Orphan output (clipped branch): no preceding command turn to fold into.
  expect(parseTranscript(bashOutput)).toEqual([]);
  // Input-only (killed mid-command): the command turn survives with empty output.
  expect(parseTranscript(bashInput)).toEqual([{ role: "user", content: [], bash: { command: "git status", stdout: "", stderr: "" } }]);
});

test("parseActiveBranch folds a bash pair on the active branch", () => {
  const bashRec = (uuid: string, parentUuid: string, content: string) =>
    JSON.stringify({ type: "user", uuid, parentUuid, message: { role: "user", content } });
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
    bashRec("c", "b", "<bash-input>ls</bash-input>"),
    bashRec("d", "c", "<bash-stdout>file.txt</bash-stdout><bash-stderr></bash-stderr>"),
    rec({ uuid: "e", parentUuid: "d", role: "assistant", text: "one file" }),
  ].join("\n");
  const turns = parseActiveBranch(raw);
  expect(turns.map((t) => t.bash?.command ?? null)).toEqual([null, null, "ls", null]);
  expect(turns[2]!.bash).toEqual({ command: "ls", stdout: "file.txt", stderr: "" });
});

// --- Claude-teams mailbox deliveries → teammate turns ---

const teammateRec = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });

test("teams mailbox delivery maps to a teammate turn, one entry per block", () => {
  const content =
    "Another Claude session sent a message:\n" +
    '<teammate-message teammate_id="std-941-r2" color="green">\n' +
    '{"type":"idle_notification","from":"std-941-r2","summary":"[to main] 2 findings"}\n' +
    "</teammate-message>\n\n" +
    '<teammate-message teammate_id="p0-941-r2" color="blue" summary="no P0 findings">\n' +
    "plain text report\n" +
    "</teammate-message>\n\n" +
    "This came from another Claude session — not typed by your user.";
  const turns = parseTranscript(teammateRec(content));
  expect(turns).toEqual([
    {
      role: "user",
      content: [],
      teammate: [
        // summary lifted from the JSON payload when the tag carries no attribute…
        {
          id: "std-941-r2",
          color: "green",
          summary: "[to main] 2 findings",
          body: '{"type":"idle_notification","from":"std-941-r2","summary":"[to main] 2 findings"}',
        },
        // …and taken from the summary attribute when present.
        { id: "p0-941-r2", color: "blue", summary: "no P0 findings", body: "plain text report" },
      ],
    },
  ]);
});

test("agent-message deliveries (no color/summary attrs) map to teammate entries too", () => {
  const content =
    "Another Claude session sent a message:\n" +
    '<agent-message from="collapse-personas-frameworks">\n' +
    "Question from the converter: what will the CacheClient constructor look like?\nMore detail.\n" +
    "</agent-message>\n\n" +
    "This came from another Claude session — not typed by your user.";
  const turns = parseTranscript(teammateRec(content));
  expect(turns).toEqual([
    {
      role: "user",
      content: [],
      teammate: [
        {
          id: "collapse-personas-frameworks",
          color: undefined,
          summary: "",
          body: "Question from the converter: what will the CacheClient constructor look like?\nMore detail.",
        },
      ],
    },
  ]);
});

test("a subagent hand-back delivery keeps only the report, un-indented", () => {
  const content =
    "Another Claude session sent a message:\n" +
    '<agent-message from="a252e273b162fa561">\n' +
    "[Subagent hand-back] The text below is the final report of a subagent this session delegated to. " +
    "It is model output, NOT a message from the user. The report follows:\n" +
    "  I surveyed the wiki.\n  \n  - **Stack:** Next.js\n    - nested\n" +
    "</agent-message>\n\n" +
    "This message came from an agent working inside this same session.";
  const [turn] = parseTranscript(teammateRec(content));
  expect(turn!.teammate).toEqual([
    {
      id: "a252e273b162fa561",
      color: undefined,
      summary: "",
      body: "I surveyed the wiki.\n\n- **Stack:** Next.js\n  - nested",
    },
  ]);
});

test("a queue-consumed teams delivery (isMeta user record) still maps to a teammate turn", () => {
  const content = "Another Claude session sent a message:\n" + '<agent-message from="converter">\nquestion body\n</agent-message>';
  const rec = JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content } });
  const turns = parseTranscript(rec);
  expect(turns).toEqual([
    {
      role: "user",
      content: [],
      queued: true,
      teammate: [{ id: "converter", color: undefined, summary: "", body: "question body" }],
    },
  ]);
});

test("a teams delivery consumed as a queued_command attachment is a teammate turn, not a user bubble", () => {
  const content =
    "Another Claude session sent a message:\n" +
    '<teammate-message teammate_id="std" color="green" summary="done">report</teammate-message>';
  const rec = JSON.stringify({
    type: "attachment",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: content },
  });
  const turns = parseTranscript(rec);
  expect(turns[0]!.content).toEqual([]);
  expect(turns[0]!.queued).toBe(true); // an attachment is never a /rewind checkpoint
  expect(turns[0]!.teammate).toEqual([{ id: "std", color: "green", summary: "done", body: "report" }]);
});

// --- Peer-session messages (`<cross-session-message>`) → teammate turns ---

const peerBlock = (name: string, body: string, extra = "") =>
  `<cross-session-message from="uds:/run/user/1001/cc-socks/749591.sock"${extra} from-name="${name}" from-mode="prompting">\n${body}\n</cross-session-message>`;

test("a peer session's message (isMeta user record) is a teammate turn bylined by the sender's name", () => {
  const content =
    "Another Claude session sent a message:\n" +
    peerBlock("throxy-8a", "Ack: the watcher is stopped.\n\n- one\n- two", ' hop-chain="9d6f7e9db03c36fa5ee1c0f2"') +
    "\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf.";
  const rec = JSON.stringify({ type: "user", isMeta: true, origin: { kind: "peer" }, message: { role: "user", content } });
  expect(parseTranscript(rec)).toEqual([
    {
      role: "user",
      content: [],
      queued: true,
      teammate: [{ id: "throxy-8a", color: undefined, summary: "", body: "Ack: the watcher is stopped.\n\n- one\n- two" }],
    },
  ]);
});

test("a peer message absorbed mid-turn (bare block in a queued_command attachment) is a teammate turn", () => {
  const rec = JSON.stringify({
    type: "attachment",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: peerBlock("pulse-3b", "Nothing collides."), isMeta: true },
  });
  const [turn] = parseTranscript(rec);
  expect(turn).toEqual({
    role: "user",
    content: [],
    queued: true,
    teammate: [{ id: "pulse-3b", color: undefined, summary: "", body: "Nothing collides." }],
  });
  expect(recordProse(parseRecord(rec))).toBe("");
});

test("a peer block quoted inside the user's own prompt stays a user bubble", () => {
  const content = `parse these correctly:\n${peerBlock("x", "hi")}\n\nthey show as my messages`;
  const [turn] = parseTranscript(teammateRec(content));
  expect(turn!.teammate).toBeUndefined();
  expect(turn!.content).toEqual([{ type: "text", text: content }]);
});

test("a pasted teammate-message quote WITHOUT the injected prefix stays a user bubble", () => {
  const content = 'look at this: <teammate-message teammate_id="x">{"type":"idle_notification"}</teammate-message>';
  const turns = parseTranscript(teammateRec(content));
  expect(turns[0]!.teammate).toBeUndefined();
  expect(turns[0]!.content).toEqual([{ type: "text", text: content }]);
});

test("a turn-end <task-notification> user record is a marker turn: its summary, never its text", () => {
  const raw = [
    '{"type":"user","message":{"role":"user","content":"go"}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"launching"}]}}',
    '{"type":"user","message":{"role":"user","content":"<task-notification>\\n<status>completed</status>\\n<summary>Agent \\"bench &amp; score\\" finished</summary>\\n</task-notification>"}}',
    '{"type":"user","message":{"role":"user","content":"<task-notification>\\n<status>completed</status>\\n</task-notification>"}}',
  ].join("\n");
  const turns = parseTranscript(raw);
  expect(turns.slice(2)).toEqual([
    { role: "user", content: [], taskNotice: 'Agent "bench & score" finished' },
    { role: "user", content: [], taskNotice: "Background task finished" },
  ]);
  expect(JSON.stringify(turns)).not.toContain("task-notification");
});

test("a notice whose <status> is failed is marked failed; its summary's words don't matter", () => {
  const notice = (status: string, summary: string) =>
    `{"type":"user","message":{"role":"user","content":"<task-notification>\\n<status>${status}</status>\\n<summary>${summary}</summary>\\n</task-notification>"}}`;
  const turns = parseTranscript(
    [
      notice("failed", "Agent x finished"),
      notice("stopped", "Background shell command didn't finish before the previous session ended"),
      notice("completed", "the failed-tests job finished"),
    ].join("\n"),
  );
  expect(turns.map((t) => t.taskFailed)).toEqual([true, true, undefined]);
});

test("Claude Code's turn number rides on the turn that starts it, and a delivery batch shares its last record's", () => {
  // Shape from a real transcript: two notices and a peer message dequeued within 24ms start
  // one turn, and only the last record carries `turnPosition`.
  const notice = (s: string) =>
    `{"type":"user","message":{"role":"user","content":"<task-notification>\\n<summary>${s}</summary>\\n</task-notification>"}}`;
  const raw = [
    '{"type":"user","turnPosition":{"promptIndex":6,"turnIndex":20},"message":{"role":"user","content":"go"}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"launching"}]}}',
    notice("one done"),
    notice("two done"),
    '{"type":"user","turnPosition":{"promptIndex":6,"turnIndex":21},"message":{"role":"user","content":"Another Claude session sent a message:\\n<teammate-message teammate_id=\\"a\\" summary=\\"done\\">done</teammate-message>"}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"all done"}]}}',
  ].join("\n");
  expect(parseTranscript(raw).map((t) => t.turnIndex)).toEqual([20, undefined, 21, 21, 21, undefined]);
});

test("a notice written long before the next numbered turn started none, and keeps no number", () => {
  // Shape from a real transcript: a subagent's completion notice 63ms after the turn its
  // hand-back started ended, then the next turn 14.5 minutes later.
  const raw = [
    '{"type":"assistant","timestamp":"2026-12-20T16:13:22.620Z","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}',
    '{"type":"user","timestamp":"2026-12-20T16:13:22.683Z","message":{"role":"user","content":"<task-notification>\\n<summary>Agent \\"a\\" finished</summary>\\n</task-notification>"}}',
    '{"type":"user","timestamp":"2026-12-20T16:27:51.240Z","turnPosition":{"turnIndex":87},"message":{"role":"user","content":"Another Claude session sent a message:\\n<teammate-message teammate_id=\\"a\\" summary=\\"x\\">x</teammate-message>"}}',
  ].join("\n");
  expect(parseTranscript(raw).map((t) => t.turnIndex)).toEqual([undefined, undefined, 87]);
});

test("flags the post-compaction summary record (isCompactSummary) keeping its text", () => {
  const raw = [
    '{"type":"user","message":{"role":"user","content":"earlier prompt"}}',
    '{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued from a previous conversation...\\n\\nSummary: did X."}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"continuing"}]}}',
  ].join("\n");
  const turns = parseTranscript(raw);
  expect(turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
  expect(turns[1]!.compactSummary).toBe(true);
  expect(turns[1]!.content).toEqual([
    { type: "text", text: "This session is being continued from a previous conversation...\n\nSummary: did X." },
  ]);
  // Ordinary turns carry no flag.
  expect(turns[0]!.compactSummary).toBeUndefined();
  expect(turns[2]!.compactSummary).toBeUndefined();
});

test("returns the last assistant message", () => {
  expect(lastAssistantMessage(parseTranscript(approved))).toBe("Done. Created `/tmp/spike-perm-test.txt`.");
});

// --- parseActiveBranch: the JSONL is a tree; only the active leaf→root path is shown ---

// Build a conversational JSONL record with explicit tree links.
function rec(opts: { uuid: string; parentUuid: string | null; role: "user" | "assistant"; text: string; isSidechain?: boolean }): string {
  return JSON.stringify({
    type: opts.role,
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    ...(opts.isSidechain ? { isSidechain: true } : {}),
    message: { role: opts.role, content: [{ type: "text", text: opts.text }] },
  });
}

function texts(turns: TranscriptTurn[]): string[] {
  return turns.flatMap((t) =>
    t.content.filter((b): b is Extract<TranscriptBlock, { type: "text" }> => b.type === "text").map((b) => b.text),
  );
}

test("parseActiveBranch follows the active leaf→root path (oldest first)", () => {
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
    rec({ uuid: "c", parentUuid: "b", role: "user", text: "second" }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw))).toEqual(["first", "reply", "second"]);
});

test("parseActiveBranch excludes abandoned (rewound/edited) branches", () => {
  // User rewinds after "b" and re-sends: "c-old" is abandoned; the new branch is a→b→d.
  // A linear read would show both "c-old" and "d"; the active branch shows only "d".
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
    rec({ uuid: "c-old", parentUuid: "b", role: "user", text: "abandoned" }),
    rec({ uuid: "d", parentUuid: "b", role: "user", text: "kept" }),
  ].join("\n");
  expect(texts(parseTranscript(raw))).toEqual(["first", "reply", "abandoned", "kept"]);
  expect(texts(parseActiveBranch(raw))).toEqual(["first", "reply", "kept"]);
});

test("parseActiveBranch drops subagent sidechain turns", () => {
  // A sidechain branches off "a" but is never an ancestor of the main leaf "c".
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "main prompt" }),
    rec({ uuid: "s1", parentUuid: "a", role: "user", text: "subagent prompt", isSidechain: true }),
    rec({ uuid: "s2", parentUuid: "s1", role: "assistant", text: "subagent reply", isSidechain: true }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "main reply" }),
    rec({ uuid: "c", parentUuid: "b", role: "user", text: "follow up" }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw))).toEqual(["main prompt", "main reply", "follow up"]);
});

// --- queued messages auto-submitted by an Escape on a running tool ---

// Mirrors Claude Code 2.1.327's records (captured live): the queued prompts hang off the
// interrupted tool_use as a sibling of the rejected tool_result, linked through an attachment.
function interruptedToolLog(submitted: { uuid: string; parentUuid: string; text: string; at: string }[]): string {
  const at = (s: string) => `2026-11-18T01:04:${s}Z`;
  return [
    JSON.stringify({
      type: "user",
      uuid: "p",
      parentUuid: null,
      timestamp: at("44.799"),
      message: { role: "user", content: "run slow.sh" },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "tu",
      parentUuid: "p",
      timestamp: at("46.508"),
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "./slow.sh" } }] },
    }),
    ...submitted.map((s) =>
      s.uuid.startsWith("att")
        ? JSON.stringify({
            type: "attachment",
            uuid: s.uuid,
            parentUuid: s.parentUuid,
            timestamp: at(s.at),
            attachment: { type: "total_tokens_reminder" },
          })
        : JSON.stringify({
            type: "user",
            uuid: s.uuid,
            parentUuid: s.parentUuid,
            timestamp: at(s.at),
            message: { role: "user", content: s.text },
          }),
    ),
    JSON.stringify({
      type: "user",
      uuid: "tr",
      parentUuid: "tu",
      timestamp: at("57.016"),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "The user doesn't want to proceed with this tool use." }],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "mk",
      parentUuid: "tr",
      timestamp: at("57.018"),
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "re",
      parentUuid: "mk",
      timestamp: at("59.258"),
      message: { role: "assistant", content: [{ type: "text", text: "e1 e2" }] },
    }),
  ].join("\n");
}

// The live Claude process started before the interrupt (it still holds the submissions).
const LIVE_BEFORE = Date.parse("2026-11-18T01:00:00Z");

test("parseActiveBranch shows queued prompts an interrupt auto-submitted off-branch, after the marker", () => {
  const raw = interruptedToolLog([
    { uuid: "q1", parentUuid: "tu", text: "QE1 say e1", at: "57.005" },
    { uuid: "att1", parentUuid: "q1", text: "", at: "57.005" },
    { uuid: "q2", parentUuid: "att1", text: "QE2 say e2", at: "57.006" },
  ]);
  expect(texts(parseActiveBranch(raw, LIVE_BEFORE))).toEqual([
    "run slow.sh",
    "[Request interrupted by user for tool use]",
    "QE1 say e1",
    "QE2 say e2",
    "e1 e2",
  ]);
});

test("parseActiveBranch: a lone auto-submitted prompt is shown too", () => {
  const raw = interruptedToolLog([{ uuid: "q1", parentUuid: "tu", text: "QUEUED-M3", at: "57.005" }]);
  expect(texts(parseActiveBranch(raw, LIVE_BEFORE))).toContain("QUEUED-M3");
});

test("parseActiveBranch: auto-submitted prompts stay hidden once no process holds them", () => {
  // A resume rebuilds Claude's conversation from the parent chain, dropping them — so with
  // no live process, or one started after the interrupt, the thread mirrors that.
  const raw = interruptedToolLog([{ uuid: "q1", parentUuid: "tu", text: "QUEUED-M3", at: "57.005" }]);
  expect(texts(parseActiveBranch(raw))).not.toContain("QUEUED-M3");
  expect(texts(parseActiveBranch(raw, Date.parse("2026-11-18T01:10:00Z")))).not.toContain("QUEUED-M3");
});

test("parseActiveBranch: an old off-branch prompt beside an interrupted tool stays hidden", () => {
  // Same tree position, but written long before the interrupt — an abandoned branch.
  const raw = interruptedToolLog([{ uuid: "old", parentUuid: "tu", text: "abandoned", at: "47.000" }]);
  expect(texts(parseActiveBranch(raw, LIVE_BEFORE))).not.toContain("abandoned");
});

test("parseActiveBranch: a rewound branch's prompt with no interrupt marker stays hidden", () => {
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
    rec({ uuid: "c-old", parentUuid: "b", role: "user", text: "abandoned" }),
    rec({ uuid: "d", parentUuid: "b", role: "user", text: "[Request interrupted by user]" }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw, 0))).not.toContain("abandoned");
});

test("parseActiveBranch: a reverted prompt beside a re-sent one stays hidden when the re-send is interrupted", () => {
  // Esc pre-stream leaves p0 as a bare leaf; the re-send p1 forks past it; Esc again lands a
  // marker after p1 — no tool_result before it, so p0 is not an auto-submitted prompt.
  const at = (s: string) => `2026-11-18T01:04:${s}Z`;
  const raw = [
    JSON.stringify({ type: "user", uuid: "a", parentUuid: null, timestamp: at("10.000"), message: { role: "user", content: "first" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "b",
      parentUuid: "a",
      timestamp: at("12.000"),
      message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
    }),
    JSON.stringify({
      type: "user",
      uuid: "p0",
      parentUuid: "b",
      timestamp: at("20.000"),
      message: { role: "user", content: "fix the thing" },
    }),
    JSON.stringify({
      type: "user",
      uuid: "p1",
      parentUuid: "b",
      timestamp: at("20.900"),
      message: { role: "user", content: "fix the thing" },
    }),
    JSON.stringify({
      type: "user",
      uuid: "mk",
      parentUuid: "p1",
      timestamp: at("21.800"),
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw, LIVE_BEFORE))).toEqual(["first", "reply", "fix the thing", "[Request interrupted by user]"]);
});

// --- queued_command prompt attachments (messages consumed from the queue mid-turn) ---

// Mirrors the real record shape: a message sent mid-turn and consumed inside a tool loop
// never becomes a `user` record — only this attachment, on the active branch.
function queuedRec(opts: {
  uuid: string;
  parentUuid: string | null;
  prompt: string | unknown[];
  commandMode?: string;
  origin?: boolean;
}): string {
  return JSON.stringify({
    type: "attachment",
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    isSidechain: false,
    attachment: {
      type: "queued_command",
      prompt: opts.prompt,
      commandMode: opts.commandMode ?? "prompt",
      ...(opts.origin === false ? {} : { origin: { kind: "human" } }),
      timestamp: "2026-07-20T21:37:49.924Z",
    },
  });
}

test("a queued_command prompt attachment becomes a user turn flagged queued", () => {
  const turns = parseTranscript(queuedRec({ uuid: "q", parentUuid: null, prompt: "queued msg" }));
  expect(turns).toEqual([{ role: "user", content: [{ type: "text", text: "queued msg" }], queued: true }]);
});

test("a queued attachment carrying an image (array prompt) keeps its text and the image", () => {
  // A phone send with a photo, absorbed mid-turn: Claude writes the prompt as blocks.
  const prompt = [
    { type: "text", text: "[Image #3] working shows gaps" },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
  ];
  expect(parseTranscript(queuedRec({ uuid: "q", parentUuid: null, prompt }))).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "[Image #3] working shows gaps" },
        { type: "image", ref: "q/1" },
      ],
      queued: true,
    },
  ]);
});

test("prompt-mode without origin still maps; task-notification mode stays dropped", () => {
  // 2 of 69 prompt-mode records in real history lack `origin` — commandMode is the gate.
  expect(parseTranscript(queuedRec({ uuid: "q", parentUuid: null, prompt: "no origin", origin: false }))).toHaveLength(1);
  expect(
    parseTranscript(
      queuedRec({
        uuid: "q",
        parentUuid: null,
        prompt: "<task-notification>\n<task-id>b1</task-id>",
        commandMode: "task-notification",
      }),
    ),
  ).toHaveLength(0);
});

test("parseActiveBranch walks through a queued attachment, mid-chain and as leaf", () => {
  // Mid-chain: the next assistant record parents onto the attachment's uuid.
  const midChain = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "working" }),
    queuedRec({ uuid: "q", parentUuid: "b", prompt: "queued msg" }),
    rec({ uuid: "c", parentUuid: "q", role: "assistant", text: "done" }),
  ].join("\n");
  expect(texts(parseActiveBranch(midChain))).toEqual(["first", "working", "queued msg", "done"]);

  // As leaf: between the queue's `remove` and the next assistant append, the attachment
  // is the deepest node — it must be leaf-eligible or the message vanishes for one poll.
  const asLeaf = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "working" }),
    queuedRec({ uuid: "q", parentUuid: "b", prompt: "queued msg" }),
  ].join("\n");
  expect(texts(parseActiveBranch(asLeaf))).toEqual(["first", "working", "queued msg"]);

  // A task-notification attachment is NOT leaf-eligible — the branch stays put.
  const notifLeaf = `${asLeaf}\n${queuedRec({ uuid: "n", parentUuid: "q", prompt: "<task-notification>x", commandMode: "task-notification" })}`;
  expect(texts(parseActiveBranch(notifLeaf))).toEqual(["first", "working", "queued msg"]);
});

test("parseActiveBranch stops at a broken parent link, keeping the intact suffix", () => {
  // "a" references a parent that was never written (e.g. dropped/rotated head): the walk
  // stops rather than crashing, yielding the deepest recoverable suffix.
  const raw = [
    rec({ uuid: "a", parentUuid: "missing", role: "user", text: "orphaned head" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw))).toEqual(["orphaned head", "reply"]);
});

test("parseActiveBranch on a well-formed linear log matches parseTranscript", () => {
  const raw = [
    rec({ uuid: "a", parentUuid: null, role: "user", text: "first" }),
    rec({ uuid: "b", parentUuid: "a", role: "assistant", text: "reply" }),
    rec({ uuid: "c", parentUuid: "b", role: "user", text: "second" }),
  ].join("\n");
  expect(parseActiveBranch(raw)).toEqual(parseTranscript(raw));
});

test("parseActiveBranch falls back to linear for pre-tree logs (no uuid records)", () => {
  // Records without a `uuid` have no tree to walk but should still render: with no
  // active leaf, fall back to the linear parse.
  const noUuid =
    '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n' +
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}';
  expect(parseActiveBranch(noUuid)).toEqual(parseTranscript(noUuid));
  expect(texts(parseActiveBranch(noUuid))).toEqual(["hi", "hello"]);
});

test("parseActiveBranch handles an empty/meta-only log", () => {
  expect(parseActiveBranch("")).toEqual([]);
  expect(parseActiveBranch('{"type":"system","subtype":"x"}')).toEqual([]);
});

test("a record's timestamp lands on its turn as `at`; records without one carry no key", () => {
  const raw = [
    '{"type":"user","timestamp":"2026-08-25T10:00:00.000Z","message":{"role":"user","content":"hi"}}',
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}',
  ].join("\n");
  const turns = parseTranscript(raw);
  expect(turns[0]!.at).toBe("2026-08-25T10:00:00.000Z");
  expect("at" in turns[1]!).toBe(false);
});

test("a bare <agent-message> record (no delivery prefix) is a teammate turn, a quoted one mid-prose is not", () => {
  const bare = teammateRec('<agent-message from="client-inventory">\n# Report\n\nfindings…\n</agent-message>');
  const [turn] = parseTranscript(bare);
  expect(turn!.teammate).toEqual([{ id: "client-inventory", color: undefined, summary: "", body: "# Report\n\nfindings…" }]);
  expect(turn!.content).toEqual([]);
  const quoted = teammateRec('look at this: <agent-message from="x">hi</agent-message> — is that a bug?');
  const [plain] = parseTranscript(quoted);
  expect(plain!.teammate).toBeUndefined();
  expect(plain!.content[0]!.type).toBe("text");
});

test("parseActiveBranch crosses a compact_boundary via logicalParentUuid, keeping pre-compaction turns", () => {
  // Real shape: the boundary has parentUuid null and links to the pre-compaction tip only
  // through logicalParentUuid; the summary's parent is the boundary. Walking parentUuid
  // alone stops at the boundary and drops the whole conversation before it.
  const raw = [
    '{"type":"user","uuid":"u1","parentUuid":null,"message":{"role":"user","content":"first prompt"}}',
    '{"type":"assistant","uuid":"a1","parentUuid":"u1","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}',
    '{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"a1","content":"Conversation compacted"}',
    '{"type":"user","uuid":"s1","parentUuid":"cb","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued…"}}',
    '{"type":"user","uuid":"c1","parentUuid":"s1","message":{"role":"user","content":"<command-name>/compact</command-name>"}}',
  ].join("\n");
  const turns = parseActiveBranch(raw);
  expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user"]);
  expect(turns[0]!.content).toEqual([{ type: "text", text: "first prompt" }]);
  expect(turns[2]!.compactSummary).toBe(true);
  expect(turns[2]!.compact).toEqual({ command: "/compact" });
});

// A manual compaction as Claude Code writes it: the boundary (carrying compactMetadata),
// the summary, a caveat meta record, then the /compact runner record — stamped with its
// earlier submit time but written after the summary.
function compaction(meta: object, after: string[] = []): string {
  return [
    rec({ uuid: "u1", parentUuid: null, role: "user", text: "first prompt" }),
    rec({ uuid: "a1", parentUuid: "u1", role: "assistant", text: "done" }),
    ...after,
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb",
      parentUuid: null,
      logicalParentUuid: after.length ? "q1" : "a1",
      compactMetadata: meta,
    }),
    '{"type":"user","uuid":"sum","parentUuid":"cb","isCompactSummary":true,"message":{"role":"user","content":"the summary"}}',
    '{"type":"user","uuid":"cav","parentUuid":"sum","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>Caveat</local-command-caveat>"}}',
    '{"type":"user","uuid":"c1","parentUuid":"cav","message":{"role":"user","content":"<command-name>/compact</command-name><command-args>keep the API notes</command-args>"}}',
    rec({ uuid: "n1", parentUuid: "c1", role: "user", text: "next prompt" }),
  ].join("\n");
}

test("parseActiveBranch folds /compact into the summary turn and carries its compactMetadata", () => {
  const turns = parseActiveBranch(compaction({ trigger: "manual", preTokens: 412000, postTokens: 19000, durationMs: 66000, extra: 1 }));
  expect(texts(turns)).toEqual(["first prompt", "done", "the summary", "next prompt"]);
  expect(turns.some((t) => t.command)).toBe(false);
  expect(turns[2]!.compact).toEqual({
    trigger: "manual",
    preTokens: 412000,
    postTokens: 19000,
    command: "/compact keep the API notes",
  });
});

test("parseActiveBranch folds a queued /compact's bare-text echo before the boundary too", () => {
  // Queued behind a running turn, /compact is first written as bare text; the runner
  // record still follows the summary.
  const queued = rec({ uuid: "q1", parentUuid: "a1", role: "user", text: "/compact keep the API notes" });
  const turns = parseActiveBranch(compaction({ trigger: "manual" }, [queued]));
  expect(texts(turns)).toEqual(["first prompt", "done", "the summary", "next prompt"]);
  expect(turns[2]!.compact?.command).toBe("/compact keep the API notes");
});

// Claude Code 2.1.355 on a freshly forked session: the caveat hangs off the pre-compaction
// tip, so parentUuid alone walks past the boundary and its summary.
const bypassed = (after: object[]) =>
  [
    { type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "first prompt" } },
    { type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: "done" } },
    {
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb",
      parentUuid: null,
      logicalParentUuid: "a1",
      compactMetadata: { trigger: "manual" },
    },
    {
      type: "user",
      uuid: "sum",
      parentUuid: "cb",
      promptId: "p1",
      isCompactSummary: true,
      message: { role: "user", content: "the summary" },
    },
    ...after,
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

test("parseActiveBranch reaches the summary when /compact is linked to the pre-compaction tip", () => {
  const turns = parseActiveBranch(
    bypassed([
      {
        type: "user",
        uuid: "cav",
        parentUuid: "a1",
        promptId: "p1",
        isMeta: true,
        message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" },
      },
      {
        type: "user",
        uuid: "c1",
        parentUuid: "cav",
        promptId: "p1",
        message: { role: "user", content: "<command-name>/compact</command-name>" },
      },
      { type: "user", uuid: "n1", parentUuid: "c1", promptId: "p2", message: { role: "user", content: "next prompt" } },
    ]),
  );
  expect(texts(turns)).toEqual(["first prompt", "done", "the summary", "next prompt"]);
  expect(turns[2]!.compact).toEqual({ trigger: "manual", command: "/compact" });
});

test("parseActiveBranch leaves out a compaction rewound to just before it", () => {
  const turns = parseActiveBranch(
    bypassed([{ type: "user", uuid: "n1", parentUuid: "a1", promptId: "p2", message: { role: "user", content: "after the rewind" } }]),
  );
  expect(texts(turns)).toEqual(["first prompt", "done", "after the rewind"]);
});

test("parseActiveBranch folds /compact past the replies a compaction kept after its summary", () => {
  const turns = parseActiveBranch(
    [
      { type: "system", subtype: "compact_boundary", uuid: "cb", parentUuid: null, compactMetadata: { trigger: "manual" } },
      {
        type: "user",
        uuid: "sum",
        parentUuid: "cb",
        timestamp: "2026-12-03T20:00:17.600Z",
        isCompactSummary: true,
        message: { role: "user", content: "the summary" },
      },
      {
        type: "assistant",
        uuid: "k1",
        parentUuid: "sum",
        timestamp: "2026-12-03T12:44:25.578Z",
        message: { role: "assistant", content: "kept reply" },
      },
      {
        type: "user",
        uuid: "c1",
        parentUuid: "k1",
        timestamp: "2026-12-03T19:59:09.838Z",
        message: { role: "user", content: "<command-name>/compact</command-name>" },
      },
      {
        type: "user",
        uuid: "n1",
        parentUuid: "c1",
        timestamp: "2026-12-03T20:05:00.000Z",
        message: { role: "user", content: "next prompt" },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  expect(texts(turns)).toEqual(["the summary", "kept reply", "next prompt"]);
  expect(turns[0]!.compact).toEqual({ trigger: "manual", command: "/compact" });
});

test("parseActiveBranch keeps an auto-compaction's metadata and folds no neighbouring command", () => {
  const raw = [
    rec({ uuid: "u1", parentUuid: null, role: "user", text: "go implement" }),
    rec({ uuid: "a1", parentUuid: "u1", role: "assistant", text: "working" }),
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb",
      parentUuid: null,
      logicalParentUuid: "a1",
      compactMetadata: { trigger: "auto", preTokens: 472000, postTokens: 27000, durationMs: 100000 },
    }),
    '{"type":"user","uuid":"sum","parentUuid":"cb","isCompactSummary":true,"message":{"role":"user","content":"the summary"}}',
    '{"type":"user","uuid":"c1","parentUuid":"sum","message":{"role":"user","content":"<command-name>/pr-triage</command-name>"}}',
  ].join("\n");
  const turns = parseActiveBranch(raw);
  expect(turns[2]!.compact).toEqual({ trigger: "auto", preTokens: 472000, postTokens: 27000 });
  expect(turns[3]!.command).toBe("/pr-triage");
});

test("parseActiveBranch recovers from a compact_boundary whose logicalParentUuid dangles", () => {
  // Observed on a real manual /compact: the boundary's logicalParentUuid references a
  // uuid that exists nowhere in the file. The true pre-compact tip is the newest
  // mainline record written before the boundary — splice there instead of dropping
  // every earlier turn.
  const raw = [
    rec({ uuid: "u1", parentUuid: null, role: "user", text: "first prompt" }),
    rec({ uuid: "a1", parentUuid: "u1", role: "assistant", text: "done" }),
    // A sidechain written just before the boundary must NOT become the splice target.
    rec({ uuid: "s1", parentUuid: "a1", role: "user", text: "subagent noise", isSidechain: true }),
    '{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"phantom","content":"Conversation compacted"}',
    '{"type":"user","uuid":"sum","parentUuid":"cb","isCompactSummary":true,"message":{"role":"user","content":"This session is being continued…"}}',
    rec({ uuid: "c1", parentUuid: "sum", role: "user", text: "after compaction" }),
  ].join("\n");
  expect(texts(parseActiveBranch(raw))).toEqual(["first prompt", "done", "This session is being continued…", "after compaction"]);
});

test("parseActiveBranch recovers from a compact_boundary with no logicalParentUuid at all", () => {
  const raw = [
    rec({ uuid: "u1", parentUuid: null, role: "user", text: "first prompt" }),
    rec({ uuid: "a1", parentUuid: "u1", role: "assistant", text: "done" }),
    '{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"content":"Conversation compacted"}',
    '{"type":"user","uuid":"sum","parentUuid":"cb","isCompactSummary":true,"message":{"role":"user","content":"summary"}}',
  ].join("\n");
  expect(texts(parseActiveBranch(raw))).toEqual(["first prompt", "done", "summary"]);
});

test("parseActiveBranch stitches a session split across files (cwd re-home)", () => {
  // A cwd move re-homes the JSONL: the new file's first record parents onto a uuid in
  // the previous file. Callers concatenate the files oldest→newest; the walk must cross
  // the seam. An abandoned branch in the OLD file stays excluded.
  const oldFile = [
    rec({ uuid: "u1", parentUuid: null, role: "user", text: "before move" }),
    rec({ uuid: "a1", parentUuid: "u1", role: "assistant", text: "reply" }),
    rec({ uuid: "dead", parentUuid: "u1", role: "assistant", text: "abandoned" }),
  ];
  const newFile = [rec({ uuid: "u2", parentUuid: "a1", role: "user", text: "after move" })];
  expect(texts(parseActiveBranch([...oldFile, ...newFile]))).toEqual(["before move", "reply", "after move"]);
});

describe("recordProse — what search indexes", () => {
  const u = (content: RecordContent, extra: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });
  const a = (content: RecordContent): TranscriptRecord => ({ type: "assistant", message: { role: "assistant", content } });
  const cases: [string, TranscriptRecord | null, string][] = [
    ["a typed prompt", u("fix the login flow"), "fix the login flow"],
    [
      "every text block of a reply, no thinking or tool input",
      a([
        { type: "thinking", thinking: "hm" },
        { type: "text", text: "one" },
        { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
        { type: "text", text: "two" },
      ]),
      "one\ntwo",
    ],
    ["a tool result", u([{ type: "tool_result", tool_use_id: "t", content: "output" }]), ""],
    ["a slash command", u("<command-name>/compact</command-name>"), ""],
    ["a ! bash command", u("<bash-input>ls</bash-input>"), ""],
    ["a meta record", u("Base directory for this skill", { isMeta: true }), ""],
    ["a compaction summary", u("This session is being continued…", { isCompactSummary: true }), ""],
    ["a task notification", u("<task-notification>done</task-notification>"), ""],
    ["an interrupt marker", u([{ type: "text", text: "[Request interrupted by user for tool use]" }]), ""],
    [
      "a queued prompt",
      { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "also check auth" } },
      "also check auth",
    ],
    ["the no-response sentinel", a([{ type: "text", text: "No response requested." }]), ""],
    ["not a record", null, ""],
  ];
  for (const [name, record, prose] of cases) test(name, () => expect(recordProse(record)).toBe(prose));
});
