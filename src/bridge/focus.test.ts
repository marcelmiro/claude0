// The `home` helper comes first: the projects dir is fixed at import, under its temp HOME.
import { TEST_HOME } from "../../test/helpers/home";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { NATIVE_STATUS_DIR } from "../core/session-state";
import { takeBack } from "../core/taken-back";
import { sessionAsk } from "./focus";

test("a row shows what the newest prompt was answered with, never what an older one was", async () => {
  const dir = `${TEST_HOME}/.claude/projects/-x`;
  mkdirSync(dir, { recursive: true });
  const typed = (text: string) => ({ type: "user", message: { role: "user", content: text } });
  const says = (...content: object[]) => ({ type: "assistant", message: { role: "assistant", content } });
  const asks = [typed("go"), says({ type: "text", text: "Two ways.\n\nNeeds you: **Pick A or B** (I recommend A)" })];
  const row = (n: number, records: object[]) => {
    const id = `22222222-2222-4333-8444-55555555555${n}`;
    writeFileSync(`${dir}/${id}.jsonl`, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    return sessionAsk(id);
  };
  expect(await row(1, asks)).toEqual({ kind: "ask", text: "Pick A or B" });
  const command = typed("<command-name>/model</command-name>\n<command-args></command-args>");
  expect(await row(2, [...asks, command])).toEqual({ kind: "ask", text: "Pick A or B" });
  const runs = { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } };
  expect(await row(3, [...asks, typed("A"), says(runs)])).toBeNull();
  const question = { type: "tool_use", id: "q", name: "AskUserQuestion", input: { questions: [{ question: "Which storage?" }] } };
  expect(await row(4, [...asks, typed("A"), says(question)])).toEqual({ kind: "ask", text: "Which storage?" });
  const answer = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q", content: "Disk" }] } };
  expect(await row(5, [...asks, typed("A"), says(question), answer, says(runs)])).toBeNull();
  const beside = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "a" }] } };
  expect(await row(6, [typed("A"), says(runs), says(question), beside])).toEqual({ kind: "ask", text: "Which storage?" });
});

test("a rewound reply asks nothing on its row", async () => {
  const dir = `${TEST_HOME}/.claude/projects/-x`;
  mkdirSync(dir, { recursive: true });
  mkdirSync(NATIVE_STATUS_DIR, { recursive: true });
  const id = "22222222-2222-4333-8444-666666666666";
  const turn = (minute: number, prompt: string, ask: string) => [
    { type: "user", timestamp: `2026-01-01T00:0${minute}:00.000Z`, message: { role: "user", content: prompt } },
    {
      type: "assistant",
      timestamp: `2026-01-01T00:0${minute}:30.000Z`,
      message: { role: "assistant", content: [{ type: "text", text: `Needs you: **${ask}** (I recommend A)` }] },
    },
  ];
  const records = [...turn(1, "go", "Pick A or B"), ...turn(2, "and now", "Delete it?")];
  writeFileSync(`${dir}/${id}.jsonl`, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const claude = (startedAt: number) =>
    writeFileSync(
      `${NATIVE_STATUS_DIR}/focus.json`,
      JSON.stringify({ kind: "interactive", sessionId: id, pid: process.pid, startedAt, updatedAt: startedAt }),
    );
  claude(Date.now() - 1000);
  expect((await sessionAsk(id))?.text).toBe("Delete it?");
  takeBack(id, "2026-01-01T00:02:00.000Z");
  expect(await sessionAsk(id)).toBeNull();
  claude(Date.now() + 1000); // a resume has the reply back
  expect((await sessionAsk(id))?.text).toBe("Delete it?");
});
