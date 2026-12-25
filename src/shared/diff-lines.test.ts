import { expect, test } from "bun:test";
import { parseDiffLines, narrowIndent } from "./diff-lines.js";

test("a patch reads as its hunk headers and marked lines, never git's file headers", () => {
  const cases: [name: string, patch: string[], want: string[]][] = [
    [
      // Once marked, a deleted `-- x` looks like a `--- ` file header and an added `++ x` like a `+++ ` one.
      "lines that look like file headers",
      ["--- a/q.sql", "+++ b/q.sql", "@@ -1,3 +1,3 @@", "--- a SQL comment", "----", "+++ incremented", " SELECT 1", ""],
      ["hunk:@@ -1,3 +1,3 @@", "del:-- a SQL comment", "del:---", "add:++ incremented", "ctx:SELECT 1"],
    ],
    [
      "mode, rename and no-newline notes",
      [
        "diff --git a/x b/x",
        "old mode 100644",
        "new mode 100755",
        "similarity index 90%",
        "rename from x",
        "rename to y",
        "index abc..def",
        "--- a/x",
        "+++ b/y",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "\\ No newline at end of file",
      ],
      ["hunk:@@ -1 +1 @@", "del:old", "add:new"],
    ],
    [
      "a rename diffed at both endpoints: two header blocks",
      [
        "diff --git a/old.ts b/old.ts",
        "deleted file mode 100644",
        "index 111..000",
        "--- a/old.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-gone",
        "diff --git a/new.ts b/new.ts",
        "new file mode 100644",
        "index 000..222",
        "--- /dev/null",
        "+++ b/new.ts",
        "@@ -0,0 +1 @@",
        "+fresh",
      ],
      ["hunk:@@ -1 +0,0 @@", "del:gone", "hunk:@@ -0,0 +1 @@", "add:fresh"],
    ],
    ["a pure rename", ["diff --git a/a.txt b/b.txt", "similarity index 100%", "rename from a.txt", "rename to b.txt"], []],
    [
      "a blank context line, and the patch's final newline",
      ["@@ -1,3 +1,3 @@", " top", "", " bottom", ""],
      ["hunk:@@ -1,3 +1,3 @@", "ctx:top", "ctx:", "ctx:bottom"],
    ],
  ];
  for (const [name, patch, want] of cases)
    expect(
      parseDiffLines(patch.join("\n")).map((l) => `${l.t}:${l.s}`),
      name,
    ).toEqual(want);
  expect(parseDiffLines(null)).toEqual([]);
});

test("indentation narrows to 2 spaces a level, and nothing else moves", () => {
  const cases: [name: string, lines: string[], want: string[]][] = [
    // The 4-steps have to outnumber the 2-step, or the file genuinely is 2-space indented.
    [
      "4 spaces, a continuation line's extra 2 kept as alignment",
      ["x", "    a", "        b", "            c", "      cont"],
      ["x", "  a", "    b", "      c", "    cont"],
    ],
    ["tabs", ["a", "\tb", "\t\tc"], ["a", "  b", "    c"]],
    [
      "spacing inside a line",
      ["x", "    a = 1    # one", "    b = 22   # two", "    | c | d |"],
      ["x", "  a = 1    # one", "  b = 22   # two", "  | c | d |"],
    ],
    ["1 space, never widened", ["a", " b", "  c"], ["a", " b", "  c"]],
    ["a blank line is no step", ["x", "    a", "", "        b", "", "        c"], ["x", "  a", "", "    b", "", "    c"]],
    [
      "a hunk header stays, and the jump across it is no step",
      ["x", "    a", "@@ -9,2 +9,2 @@    def f():", "      b"],
      ["x", "  a", "@@ -9,2 +9,2 @@    def f():", "    b"],
    ],
  ];
  const line = (s: string) => ({ t: s.startsWith("@@") ? ("hunk" as const) : ("ctx" as const), s });
  for (const [name, lines, want] of cases) expect(narrowIndent(lines.map(line)), name).toEqual(want.map(line));
});
