import { expect, test } from "bun:test";
import { mayI, relPath, toolLabel, toolWord, workWords } from "./tool-label.js";

test("a path reads relative to the session's folder, else to its home", () => {
  expect(relPath("/home/x/dev/app/src/a.ts", "/home/x/dev/app")).toBe("src/a.ts");
  expect(relPath("/home/x/dev/app2/a.ts", "/home/x/dev/app")).toBe("~/dev/app2/a.ts");
  expect(relPath("/Users/x/a.ts", undefined)).toBe("~/a.ts");
  expect(relPath("/etc/hosts", undefined)).toBe("/etc/hosts");
});

test("a label is the command, else the path, else what the call names", () => {
  expect(toolLabel({ command: "ls", description: "List" }, undefined)).toBe("ls");
  expect(toolLabel({ filePath: "/r/a.ts" }, "/r")).toBe("a.ts");
  expect(toolLabel({ notebook_path: "/r/n.ipynb", description: "d" }, "/r", false)).toBe("d");
  expect(toolLabel({ skill: "review", args: "12" }, undefined)).toBe("review 12");
  expect(toolLabel({}, undefined)).toBe("");
});

test("a tool is named by what it does, an app's by the app", () => {
  expect(toolWord("Bash")).toBe("Ran");
  expect(toolWord("mcp__slack__slack_send_message")).toBe("Used slack");
  expect(toolWord("mcp__plugin_datadog_mcp__search")).toBe("Used datadog");
  expect(toolWord("mcp__linear-server__CreateIssue")).toBe("Used linear");
  expect(toolWord("Monitor")).toBe("Used Monitor");
});

test("a step without a note says what was done", () => {
  const read = (file_path: string) => ({ name: "Read", input: { file_path } });
  expect(workWords([{ name: "Bash", input: { command: "bun test", description: "Run the tests" } }])).toBe("Run the tests");
  expect(workWords([read("/r/src/a.ts")])).toBe("Read a.ts");
  expect(workWords([read("/r/a.ts"), { name: "Bash", input: { command: "ls" } }, read("/r/a.ts"), read("/r/b.ts")])).toBe(
    "Read 2 files, ran 1 command",
  );
  expect(workWords([{ name: "Grep" }, { name: "Glob" }, { name: "mcp__slack__read" }])).toBe("Searched the files, used slack");
});

test("an approval asks what Claude would do", () => {
  expect(mayI("Edit", { file_path: "/r/src/server.ts" })).toBe("Edit server.ts?");
  expect(mayI("Bash", { command: "ls", description: "List the files." })).toBe("List the files?");
  expect(mayI("Bash", { command: "ls" })).toBe("Run this command?");
  expect(mayI("mcp__slack__slack_send_message", { message: "hi" })).toBe("Slack: send message?");
  // What it would write is an argument, never the question.
  expect(mayI("mcp__linear-server__CreateIssue", { description: "Totals are off" })).toBe("Linear: create issue?");
  expect(mayI("WebFetch", { url: "https://www.bun.sh/docs" })).toBe("Open bun.sh?");
  expect(mayI("Monitor", {})).toBe("Use Monitor?");
});
