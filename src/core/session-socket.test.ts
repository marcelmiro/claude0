import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { enqueued, sendToSession } from "./session-socket";
import { isRecord, parseJson } from "./parse";

// What a Claude session writes the moment a socket message arrives (captured from 2.1.352).
const record = (content: string) =>
  JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-18T15:56:35.809Z", sessionId: "s", content });

let dir = "";
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

/** A fake session: reads the line, then (if `records`) writes its enqueue record. */
function fakeSession(records: boolean) {
  dir = mkdtempSync(`${tmpdir()}/c0-sock-`);
  const socket = `${dir}/s.sock`;
  const transcript = `${dir}/t.jsonl`;
  writeFileSync(transcript, `${record("an older message")}\n`);
  const got: unknown[] = [];
  const server = Bun.listen({
    unix: socket,
    socket: {
      data(s, d) {
        const msg = parseJson(Buffer.from(d).toString());
        got.push(msg);
        const content = isRecord(msg) && isRecord(msg.message) ? msg.message.content : undefined;
        if (records && typeof content === "string") appendFileSync(transcript, `${record(content)}\n`);
        s.end();
      },
    },
  });
  return { socket, transcript, got, server };
}

describe("sendToSession", () => {
  test("sends one user message line and confirms it from the transcript's enqueue record", async () => {
    const f = fakeSession(true);
    expect(await sendToSession(f.socket, f.transcript, "check the deploy")).toEqual({ sent: true, confirmed: true });
    expect(f.got).toEqual([
      expect.objectContaining({ msgV: 1, type: "user", message: { role: "user", content: "check the deploy" }, priority: "next" }),
    ]);
    f.server.stop(true);
  });

  test("a message the session never records is sent but unconfirmed", async () => {
    const f = fakeSession(false);
    expect(await sendToSession(f.socket, f.transcript, "check the deploy", 300)).toEqual({ sent: true, confirmed: false });
    f.server.stop(true);
  });

  test("an older enqueue of the same text doesn't confirm a new send", async () => {
    const f = fakeSession(false);
    appendFileSync(f.transcript, `${record("check the deploy")}\n`);
    expect(await sendToSession(f.socket, f.transcript, "check the deploy", 300)).toEqual({ sent: true, confirmed: false });
    f.server.stop(true);
  });

  test("a line too big for one write is not sent, so the next pass retries it", async () => {
    const f = fakeSession(false); // reads nothing until the client is done
    const r = await sendToSession(f.socket, f.transcript, "x".repeat(8_000_000), 300);
    expect(r).toEqual({ sent: false, reason: "socket: short write" });
    f.server.stop(true);
  });

  test("no listener, or no transcript, is not sent", async () => {
    dir = mkdtempSync(`${tmpdir()}/c0-sock-`);
    writeFileSync(`${dir}/t.jsonl`, "");
    const r = await sendToSession(`${dir}/none.sock`, `${dir}/t.jsonl`, "x");
    expect(r.sent).toBe(false);
    expect(await sendToSession(`${dir}/none.sock`, `${dir}/missing.jsonl`, "x")).toEqual({ sent: false, reason: "no transcript" });
  });
});

describe("enqueued", () => {
  test("matches only an enqueue record with the exact text", () => {
    const chunk = [
      record("other"),
      JSON.stringify({ type: "queue-operation", operation: "remove", content: "mine" }),
      '{"partial line',
    ].join("\n");
    expect(enqueued(chunk, "mine")).toBe(false);
    expect(enqueued(`${chunk}\n${record("mine")}`, "mine")).toBe(true);
  });
});
