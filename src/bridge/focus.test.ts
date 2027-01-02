// The `home` helper comes first: the projects dir is fixed at import, under its temp HOME.
import { TEST_HOME } from "../../test/helpers/home";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
});
