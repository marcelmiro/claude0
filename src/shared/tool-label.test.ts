import { expect, test } from "bun:test";
import { relPath, toolLabel } from "./tool-label.js";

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
