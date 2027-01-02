import "../../test/helpers/home";
import { expect, test } from "bun:test";
import { classifyByShape, countTerms, humanPromptText, parseKept, type TermStats } from "./dictation-vocab";

test("humanPromptText: a prompt you typed, not a tool result, a command, an agent's message or a pasted document", () => {
  const read = (content: unknown) =>
    humanPromptText(JSON.stringify({ type: "user", userType: "external", message: { role: "user", content } }));
  expect(read("check the DNC sync")).toBe("check the DNC sync");
  expect(read([{ type: "text", text: "check Maestro" }])).toBe("check Maestro");
  const notYours = {
    "a tool result": [{ type: "tool_result", content: "ok" }],
    "a slash command": "<command-name>/clear</command-name>",
    "a teammate's message": "Another Claude session sent a message: <teammate-message>hi</teammate-message>",
    "a T3 agent's message": '[T3 Code: the agent in T3 thread "x" sent this message, not the user.] Review it',
    "a pasted document": "a".repeat(3000),
  };
  for (const [name, content] of Object.entries(notYours)) expect([name, read(content)]).toEqual([name, null]);
});

test("classifyByShape keeps acronyms and identifiers, sends frequent plain words to judging and drops rare ones", () => {
  const stats: TermStats = new Map();
  const say = (text: string, times: number) => {
    for (let i = 0; i < times; i++) countTerms(text, stats);
  };
  say("block the DNC row", 20);
  say("THE plan is NOW", 1);
  say("the plan is now", 30); // so the caps above were shouting, not acronyms
  say("run pr-triage then claude0", 20);
  say("ping customeros", 15);
  say("ping CustomerOS", 5); // the capitalised spelling wins from a quarter of the uses
  say("sync maestro", 20);
  say("rare zorblax", 3);
  const { kept, candidates } = classifyByShape(stats);
  expect(kept.map((k) => k.term).sort()).toEqual(["CustomerOS", "DNC", "claude0", "pr-triage"]);
  expect(candidates.map((c) => c.key)).toContain("maestro");
  expect(candidates.map((c) => c.key)).not.toContain("zorblax");
});

test("parseKept maps Claude's spellings back to the batch, ignoring list markers and anything it wasn't asked about", () => {
  const batch = [{ key: "maestro" }, { key: "emailbison" }, { key: "session" }];
  expect([...parseKept("Here are the terms:\n- Maestro\n2. EmailBison\nKubernetes\n", batch)]).toEqual([
    ["maestro", "Maestro"],
    ["emailbison", "EmailBison"],
  ]);
});
