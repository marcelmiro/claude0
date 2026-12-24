import "../../test/helpers/home";
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidAgentId, listSubagents, getSubagentTranscript, capOpeningTurn } from "./session-api";
import { subagentStatus } from "./agent-status";
import { PATHS } from "./config";
import type { TranscriptBlock, TranscriptTurn } from "../types";

const WORK = join(PATHS.dir, "subagent-fixtures");

beforeEach(() => {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
});

const asst = (blocks: unknown[], extra: object = {}) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: blocks, ...extra } });
const usr = (blocks: unknown[]) => JSON.stringify({ type: "user", message: { role: "user", content: blocks } });
const txt = (t: string) => ({ type: "text", text: t });
const think = (t: string) => ({ type: "thinking", thinking: t });
const tuse = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
const tres = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "out" });

function writeAgent(stem: string, agentId: string, jsonl: string, meta: object | null) {
  const dir = join(WORK, stem, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `agent-${agentId}.jsonl`), jsonl);
  if (meta) writeFileSync(join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta));
}

test("an agent id that could leave the subagents dir is refused", async () => {
  for (const id of ["a1b2c3", "agent-x"]) expect(isValidAgentId(id)).toBe(true);
  for (const id of ["../etc", "a/b", "a.b", "aside_question-1", ""]) expect(isValidAgentId(id)).toBe(false);
  expect(await getSubagentTranscript("any-session", "../../etc/passwd")).toBeNull();
});

test.each<[string, string[], Awaited<ReturnType<typeof subagentStatus>>]>([
  ["a final text", [asst([txt("start")]), asst([think("reasoning"), txt("All set.")])], "done"],
  ["still thinking after a text", [asst([txt("hi")]), asst([think("still going")])], "running"],
  ["a tool call open", [asst([txt("let me"), tuse("1", "Bash")])], "running"],
  ["a tool call answered", [asst([txt("call"), tuse("1", "Bash")]), usr([tres("1")])], "running"],
  ["handed back", [asst([tuse("1", "Bash")]), usr([tres("1")]), asst([tuse("2", "SubagentHandback")]), usr([tres("2")])], "done"],
  // One assistant record per call, then their results.
  [
    "handed back beside another tool",
    [asst([tuse("2", "SubagentHandback")]), asst([tuse("1", "Bash")]), usr([tres("1")]), usr([tres("2")])],
    "done",
  ],
  ["handed back, then resumed", [asst([tuse("2", "SubagentHandback")]), usr([tres("2")]), usr([txt("one more thing")])], "running"],
  ["a hand-back that failed", [asst([tuse("2", "SubagentHandback")]), usr([{ ...tres("2"), is_error: true }])], "running"],
  ["a workflow agent's structured output", [asst([think("judging")]), asst([tuse("1", "StructuredOutput")]), usr([tres("1")])], "done"],
  [
    "died on an API error",
    [
      asst([tuse("1", "Bash")]),
      usr([tres("1")]),
      JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { content: [txt("API Error: Unable to connect to API")] } }),
    ],
    "stopped",
  ],
  ["interrupted by the user", [asst([tuse("1", "Bash")]), usr([txt("[Request interrupted by user]")])], "stopped"],
  ["nothing written yet", [], "running"],
  // Past the reader's 64KB window, so it has to join two of them.
  ["a final record of 80KB", [asst([txt("start")]), asst([txt("x".repeat(80_000))])], "done"],
  ["a torn last line: the record before it", [asst([txt("complete final")]), '{"type":"assistant","message":{"role":"assi'], "done"],
])("subagentStatus: %s", async (name, records, status) => {
  const p = join(WORK, `${name}.jsonl`); // a finished agent's status is cached by path
  writeFileSync(p, records.join("\n"));
  expect(await subagentStatus(p)).toBe(status);
});

test("subagentStatus: an agent with no transcript yet is running", async () => {
  expect(await subagentStatus(join(WORK, "nope.jsonl"))).toBe("running");
});

test("listSubagents: reads fields + per-agent status, sorted by (spawnDepth, description)", async () => {
  const tx = join(WORK, "sess.jsonl");
  writeAgent("sess", "bbb", asst([txt("done work")]) + "\n", {
    agentType: "Explore",
    description: "zeta task",
    spawnDepth: 1,
  });
  writeAgent("sess", "aaa", asst([txt("a"), tuse("1", "Bash")]) + "\n", {
    agentType: "general-purpose",
    description: "alpha task",
  }); // no spawnDepth → defaults to depth 1 for the sort
  const list = await listSubagents([tx]);
  // A done agent's jsonl never changes, so its mtime is when it finished. A running one's meta file
  // is written once, at spawn, so it gives the start.
  const [running, done] = list;
  expect(typeof running?.startedAt).toBe("string");
  expect(typeof done?.finishedAt).toBe("string");
  expect(list).toEqual([
    { agentId: "aaa", agentType: "general-purpose", description: "alpha task", status: "running", startedAt: running?.startedAt },
    {
      agentId: "bbb",
      agentType: "Explore",
      description: "zeta task",
      status: "done",
      spawnDepth: 1,
      finishedAt: done?.finishedAt,
    },
  ]);
});

test("listSubagents: a half-written meta is skipped, and a session with no agents has none", async () => {
  const tx = join(WORK, "s2.jsonl");
  writeAgent("s2", "ok1", asst([txt("done")]) + "\n", { agentType: "x", description: "ok" });
  writeAgent("s2", "bad", asst([txt("done")]) + "\n", null);
  writeFileSync(join(WORK, "s2", "subagents", "agent-bad.meta.json"), "{not json");
  expect((await listSubagents([join(WORK, "no-such-session.jsonl"), tx])).map((a) => a.agentId)).toEqual(["ok1"]);
});

const block = (t: string): TranscriptBlock => ({ type: "text", text: t });
const LONG = "b".repeat(5000);
const CAPPED = `${"b".repeat(2048)}… (truncated)`;

test("capOpeningTurn caps the brief, which in a fork sits behind the inherited Agent call, and nothing else", () => {
  const brief: TranscriptTurn = { role: "user", content: [block(LONG)] };
  const reply: TranscriptTurn = { role: "assistant", content: [block(LONG)] };
  const inherited: TranscriptTurn = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }] };
  const capped = (...turns: TranscriptTurn[]) => {
    const copy = turns.map((t) => structuredClone(t));
    capOpeningTurn(copy);
    return copy;
  };
  const cappedBrief: TranscriptTurn = { role: "user", content: [block(CAPPED)] };
  expect(capped(brief, reply, brief)).toEqual([cappedBrief, reply, brief]);
  expect(capped(inherited, brief, reply)).toEqual([cappedBrief, reply]);
  expect(capped(reply, brief)).toEqual([reply, brief]);
});
