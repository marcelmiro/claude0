import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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
