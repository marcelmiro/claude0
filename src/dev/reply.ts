import { isRecord, str, strings } from "../core/parse";
import { loadNativeStatuses } from "../core/session-state";

/** Past this a prompt started no turn: a slash command, a `!` command, or an Enter the box swallowed. */
const START_MS = 5_000;
/** Claude reports itself idle before the bridge has always read its last lines. */
const TEXT_MS = 3_000;

interface Watched {
  /** The bridge that serves the session, as an origin. */
  bridge: string;
  sessionId: string;
  /** Claude's `sessions/` directory. */
  statuses: string;
}

const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);

/** What a transcript payload says Claude is stopped on, or null. */
function stoppedOn(tx: Record<string, unknown>): string | null {
  const { openQuestion: q, approval, dialog } = tx;
  if (isRecord(q)) {
    const options = records(q.options).map((o) => str(o.label) ?? "?");
    return `a question: ${str(q.question) ?? "?"} [${options.join(" | ")}]`;
  }
  if (isRecord(approval)) {
    const command = isRecord(approval.input) ? str(approval.input.command) : undefined;
    return `a permission prompt: ${str(approval.tool) ?? "a tool"}${command ? `: ${command}` : ""}`;
  }
  return isRecord(dialog) ? ["a dialog:", ...(strings(dialog.text) ?? []), ...(strings(dialog.options) ?? [])].join("\n  ") : null;
}

/**
 * Sends a prompt, then waits for its turn to end or to stop on the user. Throws when no turn starts
 * or it outlasts `timeoutMs`.
 */
export async function replyTo(
  send: () => Promise<void>,
  { bridge, sessionId, statuses }: Watched,
  timeoutMs: number,
): Promise<{ reply: string } | { stoppedOn: string }> {
  const transcript = async () => {
    const res = await fetch(`${bridge}/sessions/${sessionId}/transcript`);
    if (!res.ok) throw new Error(`The bridge refused the transcript: ${res.status} ${await res.text()}`);
    const body = await res.json();
    return isRecord(body) ? body : {};
  };
  // By time, not by count: a session just brought back has no turns yet on the bridge, then all its old ones.
  const since = new Date().toISOString();
  await send();
  const sentAt = Date.now();
  let ran = false;
  let endedAt = 0;
  let waitingAt = 0;
  for (;;) {
    const status = (await loadNativeStatuses(statuses)).get(sessionId);
    const tx = await transcript();
    const blocks = records(tx.turns)
      .filter((t) => t.role === "assistant" && (str(t.at) ?? "") >= since)
      .flatMap((t) => records(t.content));
    const reply = blocks.flatMap((b) => (b.type === "text" ? [str(b.text) ?? ""] : [])).join("\n\n");
    if (status === "running") ran = true;
    const stopped = stoppedOn(tx);
    if (stopped) return { stoppedOn: stopped };
    const now = Date.now();
    waitingAt = status === "waiting" ? waitingAt || now : 0;
    if (waitingAt && now - waitingAt > TEXT_MS) return { stoppedOn: "something the bridge can't name: see the screen" };
    if (status === "ready" && (ran || reply)) {
      endedAt ||= now;
      // Text before the last tool call isn't the answer yet.
      if (blocks.at(-1)?.type === "text" || now - endedAt > TEXT_MS) return { reply };
    } else endedAt = 0;
    if (!ran && !reply && now - sentAt > START_MS) throw new Error("No turn started. A slash command starts none: send it with --no-wait.");
    if (now - sentAt > timeoutMs) throw new Error(`Claude is still working after ${Math.round(timeoutMs / 1000)}s.`);
    await Bun.sleep(150);
  }
}
