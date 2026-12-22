/**
 * Message a running Claude session through its messaging socket (`messagingSocketPath` in
 * `~/.claude/sessions/<pid>.json`), the channel SendMessage uses: one JSON line, then the
 * session closes the connection. It queues the text as a peer message for its next turn or tool
 * round, whatever its permission mode, and leaves the input box and any draft alone. The
 * protocol is Claude Code's own and undocumented, so receipt is read back from the `enqueue`
 * record the session writes to its transcript as the message arrives (docs/inbox.md, Peer messages wake sessions).
 */
import { parseRecord } from "./claude-formats";
import { traceCatch } from "./debug";
import { errorText } from "../shared/error-text.js";

export type SocketSend = { sent: true; confirmed: boolean } | { sent: false; reason: string };

/** Whether transcript lines hold the session's `enqueue` record for `text`. */
export function enqueued(chunk: string, text: string): boolean {
  return chunk.split("\n").some((line) => {
    if (!line.includes('"enqueue"')) return false;
    const r = parseRecord(line);
    return r?.type === "queue-operation" && r.operation === "enqueue" && r.content === text;
  });
}

function writeLine(socket: string, line: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
    const done = (e?: Error) => (clearTimeout(timer), e ? reject(e) : resolve());
    Bun.connect({
      unix: socket,
      socket: {
        // Rejected before end(): Bun runs `close` inside end(), which would resolve first.
        open(s) {
          if (s.write(line) < Buffer.byteLength(line)) done(new Error("short write"));
          s.end();
        },
        close: (_s, e) => {
          if (e) traceCatch(e);
          done();
        },
        error: (_s, e) => {
          clearTimeout(timer);
          reject(e);
        },
        data() {},
      },
    }).catch((e: unknown) => {
      traceCatch(e);
      done(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

/**
 * Send `text` to the session behind `socket`. Not sent (the connection failed) is safe to retry;
 * sent but unconfirmed is not: the session may have it, and a second send would run it twice.
 */
export async function sendToSession(socket: string, transcript: string, text: string, confirmMs = 5_000): Promise<SocketSend> {
  const file = Bun.file(transcript);
  let from: number;
  try {
    from = (await file.stat()).size;
  } catch (err) {
    traceCatch(err);
    return { sent: false, reason: "no transcript" };
  }
  const line = `${JSON.stringify({ msgV: 1, msg_id: crypto.randomUUID(), type: "user", message: { role: "user", content: text }, priority: "next" })}\n`;
  try {
    await writeLine(socket, line, 3_000);
  } catch (e) {
    traceCatch(e);
    return { sent: false, reason: `socket: ${errorText(e)}` };
  }
  for (const end = Date.now() + confirmMs; Date.now() < end;) {
    await Bun.sleep(100);
    try {
      const size = (await file.stat()).size;
      if (size > from && enqueued(await file.slice(from, size).text(), text)) return { sent: true, confirmed: true };
    } catch (err) {
      traceCatch(err);
    }
  }
  return { sent: true, confirmed: false };
}
