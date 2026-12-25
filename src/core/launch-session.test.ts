import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";
import { createSession, openFork, restoreSession, seedForkTranscript, trustCursor } from "./launch-session";
import { box, screen } from "../../test/helpers/claude-screen";
import { fixture } from "../../test/helpers/fixture";

test("a directory that is gone is refused, never opened in $HOME; so is a session with no transcript", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const gone = join(PATHS.dir, "does-not-exist-repo");
  expect(await createSession(gone, "x", id)).toEqual({ ok: false, reason: "no-repo" });
  expect(await openFork(null, id, gone, {})).toEqual({ ok: false, reason: "no-repo" });
  expect(await restoreSession(id, gone)).toEqual({ ok: false, reason: "no-repo" });
  expect(await restoreSession(id, PATHS.dir)).toEqual({ ok: false, reason: "no-transcript" });
});

test("seedForkTranscript: the fork starts with its parent's history, and a file Claude already wrote stays", async () => {
  const projects = join(PATHS.dir, "projects");
  mkdirSync(join(projects, "-repo"), { recursive: true });
  writeFileSync(join(projects, "-repo", "parent.jsonl"), "history\n");
  const fork = join(projects, "-repo", "fork.jsonl");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\n");
  writeFileSync(fork, "history\nfirst turn\n");
  await seedForkTranscript("parent", "fork", "/repo", projects);
  expect(readFileSync(fork, "utf8")).toBe("history\nfirst turn\n");
  expect(readdirSync(join(projects, "-repo")).sort()).toEqual(["fork.jsonl", "parent.jsonl"]);
});

// Claude Code 2.1.281 opens the gate on "No, exit", where a blind Enter quits claude; 2.1.353 reworded it.
const REWORDED =
  " Trust this folder?\n\n /tmp/project\n\n Files here can run code without asking. Learn more\n\n ❯ No, exit\n   Yes, I trust this folder";

test.each<[string, string, string | null]>([
  ["on No", fixture("viewport/trust-gate.plain.txt"), "No, exit"],
  ["on No, reworded", REWORDED, "No, exit"],
  ["on Yes", REWORDED.replace("❯ No", "  No").replace("  Yes", "❯ Yes"), "Yes, I trust this folder"],
  ["not a prompt that quotes it", "The message was Trust this folder?\n❯ No, exit", null],
  ["not an echoed prompt", screen("❯ yes, trust it", "⏺ ok", box("❯ ")), null],
])("trustCursor: %s", (_, capture, option) => {
  expect(trustCursor(capture)).toBe(option);
});
