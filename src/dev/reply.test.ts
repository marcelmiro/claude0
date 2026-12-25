import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSandbox, type ClaudeSession, type Sandbox } from "../e2e/sandbox";
import { replyTo } from "./reply";

setDefaultTimeout(60_000);

let box: Sandbox;
beforeAll(async () => {
  box = await startSandbox();
});
afterAll(() => box?.stop());

const say = (s: ClaudeSession, text: string, timeoutMs = 25_000) =>
  replyTo(
    async () => {
      await s.type(text);
      // An Enter read together with the text is a pasted newline.
      if (text) await s.sees(new RegExp(RegExp.escape(text.slice(-10))));
      await s.keys("Enter");
    },
    { bridge: box.url, sessionId: s.id, statuses: join(box.paths.config, "sessions") },
    timeoutMs,
  );

test.concurrent("say returns this turn's reply, never the one before", async () => {
  const s = await box.open();
  expect(await say(s, "Reply with just: FIRST")).toEqual({ reply: "FIRST" });
  expect(await say(s, "Reply with just: SECOND")).toEqual({ reply: "SECOND" });
});

test.concurrent("say names the question or permission prompt Claude stopped on", async () => {
  const s = await box.open();
  const asked = await say(s, 'Ask me one question "Which colour?" with options Red, Green, Blue.');
  expect(asked).toEqual({ stoppedOn: "a question: Which colour? [Red | Green | Blue]" });
  const t = await box.open();
  expect(await say(t, "Run exactly this Bash command: echo hi")).toEqual({ stoppedOn: "a permission prompt: Bash: echo hi" });
});

test.concurrent("say fails when Claude outlasts the wait or no turn starts", async () => {
  const s = await box.open();
  await expect(say(s, "Think until I stop you.", 1000)).rejects.toThrow("still working after 1s");
  const t = await box.open();
  await expect(say(t, "")).rejects.toThrow("No turn started");
});

/** A bridge that answers every transcript request with `transcript()`. */
async function against(
  transcript: () => Response,
  run: (watched: { bridge: string; sessionId: string; statuses: string }) => Promise<void>,
) {
  const bridge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: transcript });
  const statuses = mkdtempSync(join(tmpdir(), "c0-say-"));
  try {
    await run({ bridge: `http://127.0.0.1:${bridge.port}`, sessionId: "s1", statuses });
  } finally {
    await bridge.stop(true);
    rmSync(statuses, { recursive: true });
  }
}

test.concurrent("say reports a bridge that refuses, never an old reply or a missing turn", async () => {
  await against(
    () => Response.json({ ok: false, reason: "bad-args" }, { status: 400 }),
    async (watched) => {
      await expect(replyTo(async () => {}, watched, 10_000)).rejects.toThrow("400");
    },
  );
});

test.concurrent("say gives the bridge time to name a prompt that comes late in a turn", async () => {
  const sentAt = Date.now();
  const since = () => Date.now() - sentAt;
  const approval = { tool: "Bash", input: { command: "ls" } };
  await against(
    () => Response.json({ turns: [], approval: since() > 4500 ? approval : null }),
    async (watched) => {
      const claude = (status: string) =>
        Bun.write(join(watched.statuses, "1.json"), JSON.stringify({ pid: process.pid, sessionId: "s1", kind: "interactive", status }));
      await claude("busy");
      const late = Bun.sleep(4000).then(() => claude("waiting"));
      expect(await replyTo(async () => {}, watched, 10_000)).toEqual({ stoppedOn: "a permission prompt: Bash: ls" });
      await late;
    },
  );
});

test.concurrent("say never returns turns the bridge was still loading when it was sent", async () => {
  const old = { role: "assistant", at: new Date(Date.now() - 60_000).toISOString(), content: [{ type: "text", text: "OLD" }] };
  let reads = 0;
  await against(
    () => {
      reads++;
      const reply = { ...old, at: new Date().toISOString(), content: [{ type: "text", text: "NEW" }] };
      return Response.json({ turns: reads < 2 ? [] : reads < 6 ? [old] : [old, reply] });
    },
    async (watched) => {
      await Bun.write(
        join(watched.statuses, "1.json"),
        JSON.stringify({ pid: process.pid, sessionId: "s1", kind: "interactive", status: "idle" }),
      );
      expect(await replyTo(async () => {}, watched, 10_000)).toEqual({ reply: "NEW" });
    },
  );
});

test.concurrent("say waits for the text after a turn's last tool call", async () => {
  let reads = 0;
  await against(
    () => {
      const turn = (...content: object[]) => ({ role: "assistant", at: new Date().toISOString(), content });
      const early = [turn({ type: "text", text: "LOOKING" }), turn({ type: "tool_use", name: "Read" })];
      return Response.json({ turns: ++reads < 5 ? early : [...early, turn({ type: "text", text: "ANSWER" })] });
    },
    async (watched) => {
      await Bun.write(
        join(watched.statuses, "1.json"),
        JSON.stringify({ pid: process.pid, sessionId: "s1", kind: "interactive", status: "idle" }),
      );
      expect(await replyTo(async () => {}, watched, 10_000)).toEqual({ reply: "LOOKING\n\nANSWER" });
    },
  );
});
