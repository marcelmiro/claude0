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

describe("openLaunchCall", () => {
  test("the main thread's open call matches; a finished or backgrounded one does not", () => {
    expect(openLaunchCall([pre(spawnCall)], "spawn")?.tool_use_id).toBe("call-1");
    expect(openLaunchCall([post("call-1"), pre(spawnCall)], "spawn")).toBeNull();
    expect(openLaunchCall([pre("ls")], "spawn")).toBeNull();
  });

  test("while a subagent runs, the main thread's newest call is the Agent call, so nothing matches", () => {
    const agent: HookEvent = { ...pre("", { id: "agent-1" }), tool_name: "Agent", tool_input: { prompt: "…" } };
    expect(openLaunchCall([agent, post("call-0"), pre(spawnCall, { id: "call-0" })], "spawn")).toBeNull();
  });

  test("a retry after a failed launch call matches; the failed call, which logs no PostToolUse, does not block it", () => {
    expect(openLaunchCall([pre(spawnCall, { id: "call-2" }), pre(spawnCall, { id: "call-1" })], "spawn")?.tool_use_id).toBe("call-2");
  });

  test("a failed launch call left open doesn't authorize a later call that isn't this one", () => {
    expect(openLaunchCall([pre("ls", { id: "call-2" }), pre(spawnCall, { id: "call-1" })], "spawn")).toBeNull();
  });

  test("an open call from before the last main-thread Stop is not this one", () => {
    expect(openLaunchCall([stop, pre(spawnCall)], "spawn")).toBeNull();
  });

  test("a handoff runs through the /handoff helper", () => {
    expect(openLaunchCall([pre("~/.claude/skills/handoff/origin.sh approved 'x' <<'HANDOFF'")], "handoff")).not.toBeNull();
  });
});

describe("authorizeLaunch: claude0 spawn", () => {
  test("the user's typed message in this turn authorizes up to six launches, keyed to that message", async () => {
    const auth = await spawn([typed("ok — split A and B into two sessions please")]);
    expect(auth).toEqual({ ok: true, key: `launch:spawn:${sid}:${turn}`, cap: 6, words: "split A and B into two sessions" });
  });

  test("a typed message with an image authorizes through any of its text blocks", async () => {
    const start = typed("");
    const content = [
      { type: "text", text: "see this screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
      { type: "text", text: "then split A and B into two sessions" },
    ];
    expect((await spawn([{ ...start, message: { ...start.message, content } }])).ok).toBeTrue();
  });

  test("a quote the user's message doesn't contain, or no quote, launches nothing", async () => {
    expect((await spawn([typed("look into A and B")])).ok).toBeFalse();
    expect((await spawn([typed("split A and B into two sessions")], " ")).ok).toBeFalse();
  });

  test("a turn a task notification started, with no message from the user, launches nothing", async () => {
    const auth = await spawn([typed("split A and B into two sessions", "turn-0"), notified()]);
    expect(auth.ok).toBeFalse();
  });

  test("a message the user queued into that turn does authorize", async () => {
    const auth = await spawn([notified(), queued("now split A and B into two sessions")]);
    expect(auth.ok).toBeTrue();
  });

  test("a queued message with an image authorizes through its text", async () => {
    const notice = notified();
    const q = queued("");
    const prompt = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
      { type: "text", text: "now split A and B into two sessions" },
    ];
    const withImage = { ...q, attachment: { ...q.attachment, prompt } };
    expect((await spawn([notice, withImage])).ok).toBeTrue();
  });

  test("a peer's message queued into the turn does not authorize", async () => {
    const peer = queued("split A and B into two sessions");
    peer.attachment.origin = { kind: "peer" };
    expect((await spawn([notified(), peer])).ok).toBeFalse();
  });

  test("a queued message whose time sits only inside its attachment still counts as the newest", async () => {
    const inner = (text: string) => {
      const { timestamp, ...rest } = queued(text);
      return { ...rest, attachment: { ...rest.attachment, timestamp } };
    };
    const start = typed("split A and B into two sessions");
    expect((await spawn([start, inner("wait, don't")])).ok).toBeFalse();
    const notice = notified();
    expect((await spawn([notice, inner("now split A and B into two sessions")])).ok).toBeTrue();
  });

  test("a later message in the same turn supersedes the one quoted", async () => {
    const auth = await spawn([typed("split A and B into two sessions"), queued("wait, don't")]);
    expect(auth.ok).toBeFalse();
  });

  test("a compaction summary carrying the words is not the user's message", async () => {
    const auth = await spawn([typed("work on A", "turn-0"), summary("…the user asked: split A and B into two sessions…")]);
    expect(auth.ok).toBeFalse();
  });

  test("a compaction mid-turn keeps the user's original message, with no new allowance", async () => {
    const auth = await spawn([typed("split A and B into two sessions"), summary("This session is being continued…")]);
    expect(auth).toMatchObject({ ok: true, key: `launch:spawn:${sid}:${turn}` });
  });

  test("! shell output is not the user's message", async () => {
    expect((await spawn([shellOutput("split A and B into two sessions")])).ok).toBeFalse();
  });

  test("a handoff kickoff or a wake prompt claude0 typed in is not the user's message", async () => {
    const sent = kickoff(`/tmp/handoff-${crypto.randomUUID()}.md`, { address: "uds:/tmp/s.sock", handback: true });
    expect((await spawn([typed(sent)], "Continue from")).ok).toBeFalse();
    const wake = "check CI, then split A and B into two sessions";
    expect((await spawn([typed(wake)], "split A and B", { wakes: [wake] })).ok).toBeFalse();
  });

  test("a subagent's call launches nothing, whatever the user said", async () => {
    const agent: HookEvent = { ...pre("", { id: "agent-1" }), tool_name: "Agent", tool_input: { prompt: "…" } };
    const auth = await spawn([typed("split A and B into two sessions")], undefined, { events: [agent] });
    expect(auth.ok).toBeFalse();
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
