import { expect, test } from "bun:test";
import { attachedFiles, compactSummaryBody, safeUploadName, stripAttachmentPrefix, withFileRefs, withSkill } from "./message-text.js";

const A = "/home/u/.config/claude0/uploads/1b2c/report.pdf";
const B = "/home/u/.config/claude0/uploads/9f8e/notes.txt";

test("withFileRefs: refs lead the caption; a files-only message never starts with a bare path", () => {
  expect(withFileRefs("summarize these", [A, B])).toBe(`[File: ${A}] [File: ${B}] summarize these`);
  expect(withFileRefs("", [A])).toBe(`[File: ${A}]`);
  expect(withFileRefs("just text", [])).toBe("just text");
});

test("stripAttachmentPrefix: drops image markers and file refs, in either mix", () => {
  expect(stripAttachmentPrefix(`[Image #1] [File: ${A}] what is this`)).toBe("what is this");
  expect(stripAttachmentPrefix(`[File: ${A}]`)).toBe("");
  expect(stripAttachmentPrefix("[Image #2] caption")).toBe("caption");
  // only a LEADING run is an attachment prefix
  expect(stripAttachmentPrefix(`see [File: ${A}]`)).toBe(`see [File: ${A}]`);
});

test("attachedFiles: the leading file refs, by name and where they are among the uploads", () => {
  expect(attachedFiles(`[Image #1] [File: ${A}] [File: ${B}] hi`)).toEqual([
    { name: "report.pdf", path: A.split("/").slice(-2).join("/") },
    { name: "notes.txt", path: B.split("/").slice(-2).join("/") },
  ]);
  expect(attachedFiles("no attachments")).toEqual([]);
  expect(attachedFiles("[Image #1] caption")).toEqual([]);
});

test("withSkill: the skill goes in front, the draft becomes its arguments, a leading command is replaced", () => {
  expect(withSkill("", "/compact")).toBe("/compact ");
  expect(withSkill("keep the API notes", "/compact")).toBe("/compact keep the API notes");
  expect(withSkill("/compact keep notes", "/pr-triage")).toBe("/pr-triage keep notes");
  expect(withSkill("see src/foo", "/compact")).toBe("/compact see src/foo"); // a mid-text path is not a command
});

test("safeUploadName keeps a readable name but nothing that can escape or break a [File: …] ref", () => {
  expect(safeUploadName("report.pdf")).toBe("report.pdf");
  expect(safeUploadName("Q3 plan [final].docx")).toBe("Q3-plan-final-.docx");
  expect(safeUploadName("../../etc/passwd")).toBe("passwd");
  expect(safeUploadName("C:\\Users\\me\\notes.txt")).toBe("notes.txt");
  expect(safeUploadName(".env")).toBe("env");
  expect(safeUploadName("--help")).toBe("help");
  expect(safeUploadName("")).toBe("file");
  expect(safeUploadName(`${"a".repeat(300)}.json`)).toHaveLength(100);
  expect(safeUploadName(`${"a".repeat(300)}.json`).endsWith(".json")).toBe(true);
});

test("compactSummaryBody drops the wrapper Claude Code addresses to the model", () => {
  const raw = [
    "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
    "",
    "<system-reminder>",
    "<tools-used-before-summary>Bash, Edit</tools-used-before-summary>",
    "</system-reminder>",
    "Summary:",
    "1. Primary Request and Intent:",
    "   Ship the fix.",
    "",
    "If you need specific details from before compaction (like exact code snippets), read the full transcript at: /x.jsonl",
    "Continue the conversation from where it left off without asking the user any further questions.",
    "",
    "The messages after this summary are the most recent messages from before compaction, kept verbatim.",
  ].join("\n");
  expect(compactSummaryBody(raw)).toBe("1. Primary Request and Intent:\n   Ship the fix.");
  // Without the label, the preamble and the reminders still go.
  const unlabelled =
    "This session is being continued from a previous conversation.\n<system-reminder>x</system-reminder>\nThe user asked for Y.";
  expect(compactSummaryBody(unlabelled)).toBe("The user asked for Y.");
});
