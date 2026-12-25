import "../../test/helpers/home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookEvent } from "../types";
import { kickoff } from "./handoff";
import { InboxStore } from "./inbox-store";
import { authorizeLaunch, openLaunchCall } from "./launch-auth";

const sid = "11111111-1111-1111-1111-111111111111";
const turn = "turn-1";
const dir = mkdtempSync(join(tmpdir(), "launch-auth-"));
let n = 0;

function pre(command: string, opts: { id?: string; agent?: string; prompt?: string } = {}): HookEvent {
  return {
    session_id: sid,
    hook_event_name: "PreToolUse",
    transcript_path: "",
    cwd: "",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: opts.id ?? "call-1",
    prompt_id: opts.prompt ?? turn,
    ...(opts.agent ? { agent_id: opts.agent } : {}),
  };
}
const post = (id: string): HookEvent => ({
  session_id: sid,
  hook_event_name: "PostToolUse",
  transcript_path: "",
  cwd: "",
  tool_use_id: id,
});
const stop: HookEvent = { session_id: sid, hook_event_name: "Stop", transcript_path: "", cwd: "" };

// Record shapes as Claude Code 2.1.353 logs them.
let clock = 0;
const at = () => new Date(Date.UTC(2026, 11, 20, 12, 0, clock++)).toISOString();
const typed = (text: string, promptId = turn) => ({
  type: "user",
  timestamp: at(),
  turnOrigin: "human",
  origin: { kind: "human" },
  promptSource: "typed",
  promptId,
  message: { role: "user", content: text },
});
const handoffCommand = (promptId: string) => ({
  ...typed(
    `<command-message>handoff</command-message>\n<command-name>/handoff</command-name>\n<command-args>tf-1</command-args>`,
    promptId,
  ),
  promptSource: null,
});
const notified = (promptId = turn) => ({
  type: "user",
  timestamp: at(),
  turnOrigin: "task_notification",
  origin: { kind: "task-notification" },
  promptId,
  message: { role: "user", content: "<task-notification>done</task-notification>" },
});
const summary = (text: string, promptId = turn) => ({
  type: "user",
  timestamp: at(),
  turnOrigin: "human",
  isCompactSummary: true,
  promptId,
  message: { role: "user", content: text },
});
const shellOutput = (text: string, promptId = turn) => ({
  type: "user",
  timestamp: at(),
  turnOrigin: "human",
  promptId,
  message: { role: "user", content: `<bash-stdout>${text}</bash-stdout>` },
});
const queued = (text: string) => ({
  type: "attachment",
  timestamp: at(),
  attachment: { type: "queued_command", prompt: text, commandMode: "prompt", origin: { kind: "human" }, humanTurn: true },
});

async function transcript(...records: object[]): Promise<string> {
  const path = join(dir, `t${n++}.jsonl`);
  await Bun.write(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

const spawnCall = 'claude0 spawn ~/dev/app "Fix A" --because "split A and B into two sessions" <<\'KICKOFF\'';

async function spawn(records: object[], quote = "split A and B into two sessions", opts: { events?: HookEvent[]; wakes?: string[] } = {}) {
  return authorizeLaunch({
    sessionId: sid,
    kind: "spawn",
    quote,
    events: opts.events ?? [pre(spawnCall)],
    paths: [await transcript(...records)],
    wakePrompts: opts.wakes ?? [],
  });
}

test("openLaunchCall: only the main thread's newest call this turn, still open", () => {
  const agent: HookEvent = { ...pre("", { id: "agent-1" }), tool_name: "Agent", tool_input: { prompt: "…" } };
  // Newest first. A failed call logs no PostToolUse, so it stays open.
  const cases: [name: string, events: HookEvent[], id: string | undefined][] = [
    ["open", [pre(spawnCall)], "call-1"],
    ["finished or backgrounded", [post("call-1"), pre(spawnCall)], undefined],
    ["another command", [pre("ls")], undefined],
    ["a subagent's", [pre(spawnCall, { agent: "a1" })], undefined],
    [
      "a subagent running: the newest call is the one that started it",
      [agent, post("call-0"), pre(spawnCall, { id: "call-0" })],
      undefined,
    ],
    ["a retry after a failed one", [pre(spawnCall, { id: "call-2" }), pre(spawnCall)], "call-2"],
    ["another call after a failed one", [pre("ls", { id: "call-2" }), pre(spawnCall)], undefined],
    ["from before the last Stop", [stop, pre(spawnCall)], undefined],
  ];
  for (const [name, events, id] of cases) expect([name, openLaunchCall(events, "spawn")?.tool_use_id]).toEqual([name, id]);
});

describe("authorizeLaunch: claude0 spawn", () => {
  const asked = "split A and B into two sessions";
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };
  const withContent = (r: ReturnType<typeof typed>, content: object[]) => ({ ...r, message: { ...r.message, content } });
  const withAttachment = (r: ReturnType<typeof queued>, over: object) => ({ ...r, attachment: { ...r.attachment, ...over } });
  // Some queued attachments carry their time only inside `attachment`.
  const innerTime = (text: string) => {
    const { timestamp, ...r } = queued(text);
    return { ...r, attachment: { ...r.attachment, timestamp } };
  };

  test("the user's typed message in this turn authorizes up to six launches, keyed to that message", async () => {
    const auth = { ok: true, key: `launch:spawn:${sid}:${turn}`, cap: 6, words: asked } as const;
    expect(await spawn([typed(`ok — ${asked} please`)])).toEqual(auth);
    // A compaction mid-turn keeps the message, with no new allowance.
    expect(await spawn([typed(asked), summary("This session is being continued…")])).toEqual(auth);
  });

  test("the user's own words authorize, however they reached the turn", async () => {
    const cases: [name: string, records: object[]][] = [
      [
        "typed around an image",
        [withContent(typed(""), [{ type: "text", text: "see this" }, image, { type: "text", text: `then ${asked}` }])],
      ],
      ["queued into a turn a notification started", [notified(), queued(`now ${asked}`)]],
      ["queued with an image", [notified(), withAttachment(queued(""), { prompt: [image, { type: "text", text: `now ${asked}` }] })]],
      ["queued, its time inside the attachment", [notified(), innerTime(`now ${asked}`)]],
    ];
    for (const [name, records] of cases) expect([name, (await spawn(records)).ok]).toEqual([name, true]);
  });

  test("nothing launches without the user's words in their newest message this turn", async () => {
    const sent = kickoff(`/tmp/handoff-${crypto.randomUUID()}.md`, { address: "uds:/tmp/s.sock", handback: true });
    const wake = `check CI, then ${asked}`;
    const agent: HookEvent = { ...pre("", { id: "agent-1" }), tool_name: "Agent", tool_input: { prompt: "…" } };
    const cases: [name: string, records: object[], quote?: string, opts?: Parameters<typeof spawn>[2]][] = [
      ["not what they said", [typed("look into A and B")]],
      ["an empty quote", [typed(asked)], " "],
      ["said in an earlier turn, this one a notification's", [typed(asked, "turn-0"), notified()]],
      ["a peer's queued message", [notified(), withAttachment(queued(asked), { origin: { kind: "peer" } })]],
      ["superseded by a queued message", [typed(asked), queued("wait, don't")]],
      ["superseded by one with its time inside the attachment", [typed(asked), innerTime("wait, don't")]],
      ["a compaction summary carrying the words", [typed("work on A", "turn-0"), summary(`…the user asked: ${asked}…`)]],
      ["! shell output", [shellOutput(asked)]],
      ["a handoff kickoff claude0 typed", [typed(sent)], "Continue from"],
      ["a wake prompt claude0 typed", [typed(wake)], asked, { wakes: [wake] }],
      ["a subagent's call", [typed(asked)], asked, { events: [agent] }],
    ];
    for (const [name, records, quote, opts] of cases) expect([name, (await spawn(records, quote, opts)).ok]).toEqual([name, false]);
  });
});

describe("authorizeLaunch: /handoff", () => {
  const helper = pre("~/.claude/skills/handoff/origin.sh approved 'x' <<'HANDOFF'");
  const handoff = async (...records: object[]) =>
    authorizeLaunch({ sessionId: sid, kind: "handoff", events: [helper], paths: [await transcript(...records)], wakePrompts: [] });

  test("the user's /handoff authorizes one launch, also after they answer its handback question", async () => {
    expect(await handoff(handoffCommand("h1"))).toEqual({ ok: true, key: `launch:handoff:${sid}:h1`, cap: 1, words: "/handoff" });
    expect((await handoff(handoffCommand("h1"), typed("yes, report back", turn))).ok).toBeTrue();
  });

  test("without a recent /handoff, the helper only offers", async () => {
    expect((await handoff(typed("hand this off"))).ok).toBeFalse();
    expect((await handoff(handoffCommand("h1"), typed("yes"), typed("something else"))).ok).toBeFalse();
  });
});

describe("InboxStore launch claims and wake prompts", () => {
  test("a cap holds across connections", () => {
    const path = join(dir, "inbox.db");
    const a = new InboxStore(path);
    const b = new InboxStore(path);
    const claims = Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).claimLaunch("launch:spawn:s:p", 6));
    expect(claims.filter(Boolean)).toHaveLength(6);
    expect(a.claimLaunch("launch:spawn:s:other", 6)).toBeTrue();
    a.close();
    b.close();
  });

  test("every wake prompt a snooze carried is listed", () => {
    const store = new InboxStore(":memory:");
    store.snooze(sid, Date.now() + 60_000, Date.now(), null, "check the deploy");
    store.snooze(sid, Date.now() + 60_000, Date.now(), null, null);
    expect(store.wakePrompts(sid)).toEqual(["check the deploy"]);
    store.close();
  });
});
