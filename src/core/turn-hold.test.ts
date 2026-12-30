import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import {
  asksUser,
  endsRunning,
  handsBack,
  hasOwnWait,
  holdsAlert,
  lastReply,
  readTurnEnd,
  stepHold,
  stillHolds,
  HOLD_CAP_MS,
  WAIT_GONE_GRACE_MS,
} from "./turn-hold";

test("the status lines every session is told to write (session-context.md) are the ones the hold parses", async () => {
  const context = await Bun.file(`${import.meta.dir}/../session-context.md`).text();
  const running = context.match(/`(Running: [^`]+)`/)?.[1];
  const needsYou = context.match(/`(Needs you: [^`]+)`/)?.[1];
  expect(running && endsRunning(`Report.\n\n${running}`)).toBe(true);
  expect(needsYou && asksUser(`Report.\n\n${needsYou}`)).toBe(true);
  const done = context.match(/`(Done: [^`]+)`/)?.[1];
  expect(done && handsBack(`Report.\n\n${done}`)).toBe(true);
});

let dir: string;
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/c0-turn-hold-`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: object[]): string {
  const path = `${dir}/t${n++}.jsonl`;
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

const human = (text: string) => ({
  type: "user",
  turnOrigin: "human",
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const notification = {
  type: "user",
  turnOrigin: "task_notification",
  origin: { kind: "task-notification" },
  message: { role: "user", content: "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>" },
};
const toolUse = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } };
const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
const say = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const bookkeeping = { type: "system", subtype: "turn_duration" };

const peer = {
  type: "user",
  isMeta: true,
  turnOrigin: "peer",
  origin: { kind: "peer" },
  message: { role: "user", content: "Another Claude session sent a message:\n<agent-message>…" },
};
const queued = (prompt: string) => ({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt } });
const bigResult = {
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(40_000) }] },
};

test.each<[string, object[], { text: string; harnessStarted: boolean } | null]>([
  ["a typed prompt's", [human("fix it"), toolUse, toolResult, say("Pushed."), bookkeeping], { text: "Pushed.", harnessStarted: false }],
  [
    "a task notification's, though the turn before was typed",
    [human("go"), say("started"), notification, toolUse, toolResult, say("Round 2 pushed.")],
    { text: "Round 2 pushed.", harnessStarted: true },
  ],
  [
    "one Claude Code's filler follows: what Claude said",
    [notification, say("Merge #12?"), say("No response requested.")],
    { text: "Merge #12?", harnessStarted: true },
  ],
  ["an agent's hand-back", [human("go"), say("x"), peer, say("Report read.")], { text: "Report read.", harnessStarted: true }],
  [
    "a notification's, with a prompt typed into it: yours",
    [notification, toolUse, queued("also check the logs"), toolResult, say("Checked.")],
    { text: "Checked.", harnessStarted: false },
  ],
  [
    "a notification's, with another notification absorbed",
    [notification, toolUse, queued("<task-notification>\n<task-id>b2</task-id>"), toolResult, say("Both done.")],
    { text: "Both done.", harnessStarted: true },
  ],
  [
    "a compaction's continuation: the origin of the turn it continues",
    [
      {
        type: "user",
        turnOrigin: "peer",
        message: { role: "user", content: "This session is being continued from a previous conversation…" },
      },
      say("Resumed the round."),
    ],
    { text: "Resumed the round.", harnessStarted: true },
  ],
  [
    "a record from before `turnOrigin`: by origin.kind",
    [{ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>…" } }, say("Done.")],
    { text: "Done.", harnessStarted: true },
  ],
  [
    "one that ends on a tool call: its last text",
    [notification, say("Arming the wait."), toolUse, toolResult],
    { text: "Arming the wait.", harnessStarted: true },
  ],
  [
    "one longer than the first window read",
    [notification, ...Array.from({ length: 6 }, () => bigResult), say("Long round done.")],
    { text: "Long round done.", harnessStarted: true },
  ],
  [
    "one whose multi-byte start record straddles a window edge",
    [human("hi"), say("ok"), { ...notification, message: { role: "user", content: "→".repeat(30_000) } }, say("Round done.")],
    { text: "Round done.", harnessStarted: true },
  ],
  ["one whose start isn't in the file: unreadable", [toolResult, say("orphan")], null],
  ["one with no text yet: unreadable, not the turn before", [notification, say("Round done."), human("stop"), toolUse, toolResult], null],
])("readTurnEnd: %s", async (_name, records, turn) => {
  expect(await readTurnEnd(transcript(records))).toEqual(turn);
});

const meta = (content: string) => ({ type: "user", message: { role: "user", content } });
const done = say("Merged.\n\nDone: close me.");
const summary = {
  type: "user",
  isCompactSummary: true,
  message: { role: "user", content: "This session is being continued from a previous conversation…" },
};

test.each<[string, object[], string]>([
  ["the turn's final text", [human("go"), say("Looking."), toolUse, toolResult, say("Pushed."), bookkeeping], "Pushed."],
  [
    "past a /compact",
    [
      human("go"),
      done,
      { type: "system", subtype: "compact_boundary" },
      summary,
      meta("<command-name>/compact</command-name>"),
      meta("<local-command-stdout>Compacted</local-command-stdout>"),
    ],
    "Merged.\n\nDone: close me.",
  ],
  [
    "past a /model",
    [human("go"), done, meta("<command-name>/model</command-name>"), meta("<local-command-stdout>Set model</local-command-stdout>")],
    "Merged.\n\nDone: close me.",
  ],
  ["of a turn whose start is in another directory's file", [toolResult, done], "Merged.\n\nDone: close me."],
  ["past Claude Code's filler", [human("go"), done, say("No response requested.")], "Merged.\n\nDone: close me."],
  ["none yet", [human("go"), toolUse, toolResult], ""],
])("lastReply: %s", async (_name, records, text) => {
  expect(await lastReply(transcript(records))).toBe(text);
});

test("lastReply: none in a missing file", async () => {
  expect(await lastReply(`${dir}/missing.jsonl`)).toBe("");
});

test("readTurnEnd: a missing file is unreadable", async () => {
  expect(await readTurnEnd(`${dir}/missing.jsonl`)).toBeNull();
});

test.each([
  ["a question at the end", "Merged the fix. Should I also backfill?", true],
  ["a Needs you line above the end", `Needs you: merge #12 (I recommend yes)\n\n${"detail ".repeat(60)}`, true],
  ["a bold one", "**Needs you:** answer Q1–Q2", true],
  ["a question ending on a link", "Should I merge [PR #50](https://github.com/o/r/pull/50)?", true],
  ["a question ending on a bare URL", "Is it live at https://example.com/a?", true],
  ["a status line", "Running: CI on #12, ETA 8m, armed: ci-wait", false],
  ["a ? in a code block", "Ran it:\n```\nif x? y : z\n```\nAll green.", false],
  ["a ? in inline code", "Polling `gh api repos/x?per_page=1` until it lands.", false],
  ["a ? in a URL", "See https://example.com/a?b=1 for the run.", false],
  ["a question the reply answered", "Why did it fail? A stale lock.\n\nDone: close me.", false],
  ["a question far above the end", `Why did it fail? It was the cache.\n${"detail ".repeat(60)}`, false],
])("asksUser: %s", (_name, text, asks) => {
  expect(asksUser(text)).toBe(asks);
});

test.each([
  ["as the last line", "Pushed round 3.\n\nRunning: Codex review on 1a2b, ETA ~15 min, armed: wait_codex", true],
  ["in bold", "**Running:** CI, armed: ci-wait\n", true],
  ["above another status", "Running: CI\n\nDone — close me.", false],
  ["in prose", "Still running the backfill.", false],
])("endsRunning: a Running line %s", (_name, text, ends) => {
  expect(endsRunning(text)).toBe(ends);
});

test.each([
  ["a Done line", "Merged.\n\nDone: close me.", true],
  ["one with a dash", "Merged.\n\nDone — close me.", true],
  ["a bold one", "**Done:** close me.", true],
  ["an italic one", "_Done:_ close me.", true],
  ["one above an italic optional idea", "Done: close me.\n_Also possible: a changelog entry._", true],
  ["one above an optional idea", "Done: close me.\nAlso possible: a changelog entry.", true],
  ["a question", "Merged. Should I also backfill?", true],
  ["a Needs you line", "Needs you: merge #12 (I recommend yes)", true],
  ["a Running line under a finished item", "Done: round 3 is pushed.\n\nRunning: CI, armed: ci-wait", false],
  ["a question on a Running line", "Running: CI, armed: ci-wait. Also needs you: OK to open the ticket?", true],
  ["a question above a Running line", "Should I also open the ticket?\n\nRunning: CI, armed: ci-wait", true],
  ["a bare Done", "Done.", false],
  ["done in prose", "Done with round 3; I'll report when CI finishes.", false],
])("handsBack: %s", (_name, text, back) => {
  expect(handsBack(text)).toBe(back);
});

test("holdsAlert: holds a harness-started or still-running turn that asks nothing, with an own wait", () => {
  const plain = "CI is still running; I'll report when it finishes.";
  const running = "Pushed.\n\nRunning: CI, ETA 8m, armed: ci-wait";
  expect(holdsAlert({ text: plain, harnessStarted: true }, true)).toBe(true);
  expect(holdsAlert({ text: running, harnessStarted: false }, true)).toBe(true);
  expect(holdsAlert({ text: plain, harnessStarted: false }, true)).toBe(false); // a turn you started
  expect(holdsAlert({ text: `${plain} Want me to merge?`, harnessStarted: true }, true)).toBe(false);
  expect(holdsAlert({ text: "Merged.\n\nDone: close me.", harnessStarted: true }, true)).toBe(false);
  expect(holdsAlert({ text: plain, harnessStarted: true }, false)).toBe(false); // no wait of its own
  expect(holdsAlert(null, true)).toBe(false); // unreadable turn
});

test("hasOwnWait: only a non-service task the current process launched", () => {
  const start = 1_000;
  expect(hasOwnWait([{ launchedAt: 1_500 }], start)).toBe(true);
  expect(hasOwnWait([{ launchedAt: 500 }], start)).toBe(false); // a fork's copied parent record, or a previous process's
  expect(hasOwnWait([{ launchedAt: 1_500, service: true }], start)).toBe(false);
  expect(hasOwnWait([{}], start)).toBe(false); // launch time unknown
  expect(hasOwnWait([{ launchedAt: 1_500 }], null)).toBe(false); // no live process
});

const held = { since: 10_000, sessionId: "s1" };
const pane = { sessionId: "s1", status: "ready" as const, viewed: false, ownWait: true, turnHolds: true };

const gone = { ...pane, ownWait: false };
const lateGone = { ...held, waitGoneSince: 20_000 };
const release = { kind: "release", since: held.since } as const;

test.each<[string, ...Parameters<typeof stepHold>, ReturnType<typeof stepHold>]>([
  ["dropped once a new turn runs", held, { ...pane, status: "running" }, 20_000, { kind: "drop" }],
  ["dropped once a prompt is up", held, { ...pane, status: "waiting" }, 20_000, { kind: "drop" }],
  ["dropped for another session in the pane", held, { ...pane, sessionId: "s2" }, 20_000, { kind: "drop" }],
  ["dropped once the pane is viewed", held, { ...pane, viewed: true }, 20_000, { kind: "drop" }],
  ["kept while the wait runs, forgetting that it looked gone", { ...held, waitGoneSince: 15_000 }, pane, 20_000, { kind: "keep", held }],
  ["released at the cap", held, pane, held.since + HOLD_CAP_MS, release],
  ["released when a final question landed late", held, { ...pane, turnHolds: false }, 20_000, release],
  ["kept when the wait has just gone", held, gone, 20_000, { kind: "keep", held: lateGone }],
  ["kept within the grace", lateGone, gone, 20_000 + WAIT_GONE_GRACE_MS - 1, { kind: "keep", held: lateGone }],
  ["released after it", lateGone, gone, 20_000 + WAIT_GONE_GRACE_MS, release],
])("stepHold: %s", (_name, hold, now, at, step) => {
  expect(stepHold(hold, now, at)).toEqual(step);
});

test("stillHolds: the next turn starting reads as unreadable and keeps the hold; a late question releases it", () => {
  expect(stillHolds(null)).toBe(true);
  expect(stillHolds({ text: "Round done.", harnessStarted: true })).toBe(true);
  expect(stillHolds({ text: "Round done. Merge it?", harnessStarted: true })).toBe(false);
});
