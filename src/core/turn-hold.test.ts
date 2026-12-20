import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import {
  asksUser,
  endsRunning,
  hasOwnWait,
  holdsAlert,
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

// --- readTurnEnd ---

test("readTurnEnd: a typed prompt's turn is not harness-started", async () => {
  const path = transcript([human("fix it"), toolUse, toolResult, say("Pushed. Waiting on CI."), bookkeeping]);
  expect(await readTurnEnd(path)).toEqual({ text: "Pushed. Waiting on CI.", harnessStarted: false });
});

test("readTurnEnd: a task notification's turn is harness-started, and only the latest turn counts", async () => {
  const path = transcript([human("go"), say("started"), notification, toolUse, toolResult, say("Round 2 pushed.")]);
  expect(await readTurnEnd(path)).toEqual({ text: "Round 2 pushed.", harnessStarted: true });
});

test("readTurnEnd: an agent's hand-back (a peer turn, recorded as meta) is harness-started", async () => {
  const peer = {
    type: "user",
    isMeta: true,
    turnOrigin: "peer",
    origin: { kind: "peer" },
    message: { role: "user", content: "Another Claude session sent a message:\n<agent-message>…" },
  };
  expect(await readTurnEnd(transcript([human("go"), say("x"), peer, say("Report read.")]))).toEqual({
    text: "Report read.",
    harnessStarted: true,
  });
});

test("readTurnEnd: a prompt typed into a notification's turn makes it yours", async () => {
  const queued = { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "also check the logs" } };
  const path = transcript([notification, toolUse, queued, toolResult, say("Checked.")]);
  expect(await readTurnEnd(path)).toEqual({ text: "Checked.", harnessStarted: false });
});

test("readTurnEnd: a queued task notification absorbed mid-turn doesn't", async () => {
  const absorbed = {
    type: "attachment",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: "<task-notification>\n<task-id>b2</task-id>" },
  };
  const path = transcript([notification, toolUse, absorbed, toolResult, say("Both done.")]);
  expect(await readTurnEnd(path)).toEqual({ text: "Both done.", harnessStarted: true });
});

test("readTurnEnd: a compaction's continuation record keeps the origin of the turn it continues", async () => {
  const continued = {
    type: "user",
    turnOrigin: "peer",
    message: { role: "user", content: "This session is being continued from a previous conversation…" },
  };
  expect(await readTurnEnd(transcript([continued, say("Resumed the round.")]))).toEqual({
    text: "Resumed the round.",
    harnessStarted: true,
  });
});

test("readTurnEnd: records from before `turnOrigin` fall back to origin.kind", async () => {
  const old = { type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>…" } };
  expect(await readTurnEnd(transcript([old, say("Done.")]))).toEqual({ text: "Done.", harnessStarted: true });
});

test("readTurnEnd: the final text is the last one with text, past trailing tool calls", async () => {
  const path = transcript([notification, say("Arming the wait."), toolUse, toolResult]);
  expect(await readTurnEnd(path)).toEqual({ text: "Arming the wait.", harnessStarted: true });
});

test("readTurnEnd: a turn whose start isn't in the file, or with no text, reads as null", async () => {
  expect(await readTurnEnd(transcript([toolResult, say("orphan")]))).toBeNull();
  expect(await readTurnEnd(transcript([human("go"), toolUse]))).toBeNull();
  expect(await readTurnEnd(`${dir}/missing.jsonl`)).toBeNull();
});

test("readTurnEnd: a turn longer than the first window is read whole", async () => {
  const big = {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(40_000) }] },
  };
  const path = transcript([notification, ...Array.from({ length: 6 }, () => big), say("Long round done.")]);
  expect(await readTurnEnd(path)).toEqual({ text: "Long round done.", harnessStarted: true });
});

test("readTurnEnd: a multi-byte start record across a window edge is read whole", async () => {
  const wide = { ...notification, message: { role: "user", content: "→".repeat(30_000) } };
  const path = transcript([human("hi"), say("ok"), wide, say("Round done.")]);
  expect(await readTurnEnd(path)).toEqual({ text: "Round done.", harnessStarted: true });
});

// --- asksUser / endsRunning ---

test("asksUser: a question near the end, or a Needs you line anywhere", () => {
  expect(asksUser("Merged the fix. Should I also backfill?")).toBe(true);
  expect(asksUser("Needs you: merge #12 (I recommend yes)\n\nRunning: CI")).toBe(true);
  expect(asksUser("**Needs you:** answer Q1–Q2")).toBe(true);
  expect(asksUser("Running: CI on #12, ETA 8m, armed: ci-wait")).toBe(false);
});

test("asksUser: a question ending on a link or a bare URL still asks", () => {
  expect(asksUser("Should I merge [PR #50](https://github.com/o/r/pull/50)?")).toBe(true);
  expect(asksUser("Is it live at https://example.com/a?")).toBe(true);
});

test("asksUser: question marks in code, URLs, or far above the end ask nothing", () => {
  expect(asksUser("Ran it:\n```\nif x? y : z\n```\nAll green.")).toBe(false);
  expect(asksUser("Polling `gh api repos/x?per_page=1` until it lands.")).toBe(false);
  expect(asksUser("See https://example.com/a?b=1 for the run.")).toBe(false);
  expect(asksUser(`Why did it fail? It was the cache.\n${"detail ".repeat(60)}`)).toBe(false);
});

test("endsRunning: only a Running status line as the last line", () => {
  expect(endsRunning("Pushed round 3.\n\nRunning: Codex review on 1a2b, ETA ~15 min, armed: wait_codex")).toBe(true);
  expect(endsRunning("**Running:** CI, armed: ci-wait\n")).toBe(true);
  expect(endsRunning("Running: CI\n\nDone — close me.")).toBe(false);
  expect(endsRunning("Still running the backfill.")).toBe(false);
});

// --- holdsAlert ---

test("holdsAlert: holds a harness-started or still-running turn that asks nothing, with an own wait", () => {
  const plain = "CI is still running; I'll report when it finishes.";
  const running = "Pushed.\n\nRunning: CI, ETA 8m, armed: ci-wait";
  expect(holdsAlert({ text: plain, harnessStarted: true }, true)).toBe(true);
  expect(holdsAlert({ text: running, harnessStarted: false }, true)).toBe(true);
  expect(holdsAlert({ text: plain, harnessStarted: false }, true)).toBe(false); // a turn you started
  expect(holdsAlert({ text: `${plain} Want me to merge?`, harnessStarted: true }, true)).toBe(false);
  expect(holdsAlert({ text: plain, harnessStarted: true }, false)).toBe(false); // no wait of its own
  expect(holdsAlert(null, true)).toBe(false); // unreadable turn
});

// --- hasOwnWait ---

test("hasOwnWait: only a non-service task the current process launched", () => {
  const start = 1_000;
  expect(hasOwnWait([{ launchedAt: 1_500 }], start)).toBe(true);
  expect(hasOwnWait([{ launchedAt: 500 }], start)).toBe(false); // a fork's copied parent record, or a previous process's
  expect(hasOwnWait([{ launchedAt: 1_500, service: true }], start)).toBe(false);
  expect(hasOwnWait([{}], start)).toBe(false); // launch time unknown
  expect(hasOwnWait([{ launchedAt: 1_500 }], null)).toBe(false); // no live process
});

// --- stepHold ---

const held = { since: 10_000, sessionId: "s1" };
const pane = { sessionId: "s1", status: "ready" as const, viewed: false, ownWait: true, turnHolds: true };

test("stepHold: dropped on a new turn, another session, or a viewed pane", () => {
  expect(stepHold(held, { ...pane, status: "running" }, 20_000).kind).toBe("drop");
  expect(stepHold(held, { ...pane, status: "waiting" }, 20_000).kind).toBe("drop");
  expect(stepHold(held, { ...pane, sessionId: "s2" }, 20_000).kind).toBe("drop");
  expect(stepHold(held, { ...pane, sessionId: undefined, status: undefined }, 20_000).kind).toBe("drop");
  expect(stepHold(held, { ...pane, viewed: true }, 20_000).kind).toBe("drop");
});

test("stepHold: kept while the wait runs, released at the cap", () => {
  expect(stepHold({ ...held, waitGoneSince: 15_000 }, pane, 20_000)).toEqual({ kind: "keep", held });
  expect(stepHold(held, pane, held.since + HOLD_CAP_MS)).toEqual({ kind: "release", since: held.since });
});

test("stepHold: released only after the wait has been gone for the grace", () => {
  const gone = { ...pane, ownWait: false };
  const first = stepHold(held, gone, 20_000);
  expect(first).toEqual({ kind: "keep", held: { ...held, waitGoneSince: 20_000 } });
  expect(stepHold({ ...held, waitGoneSince: 20_000 }, gone, 20_000 + WAIT_GONE_GRACE_MS - 1).kind).toBe("keep");
  expect(stepHold({ ...held, waitGoneSince: 20_000 }, gone, 20_000 + WAIT_GONE_GRACE_MS)).toEqual({ kind: "release", since: held.since });
});

test("readTurnEnd: a turn with no text of its own is unreadable, not the previous turn", async () => {
  const path = transcript([notification, say("Round done."), human("stop"), toolUse, toolResult]);
  expect(await readTurnEnd(path)).toBeNull();
});

test("stepHold: released once the turn's text no longer holds (a final question landed late)", () => {
  expect(stepHold(held, { ...pane, turnHolds: false }, 20_000)).toEqual({ kind: "release", since: held.since });
});

test("stillHolds: the next turn starting reads as unreadable and keeps the hold; a late question releases it", async () => {
  const next = transcript([notification, say("Round done.\n\nRunning: CI"), notification]);
  expect(stillHolds(await readTurnEnd(next))).toBe(true);
  const late = transcript([notification, say("Round done. Merge it?")]);
  expect(stillHolds(await readTurnEnd(late))).toBe(false);
});
