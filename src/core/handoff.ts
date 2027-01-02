import { constants } from "node:fs";
import { open, realpath, stat, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { eventsNewestFirst } from "./hook-events";
import { InboxStore, type HandoffOffer } from "./inbox-store";
import type { ActionReply, HandoffRefusalText, PendingHandoff } from "../types";
import { jsonlLines } from "./jsonl-reader";
import { humanInput } from "./human-input";
import { resolveTranscriptPath, resolveTranscriptPaths } from "./last-turn";
import { authorizeLaunch } from "./launch-auth";
import { trustCursor } from "./launch-session";
import { hasInteractiveSession } from "./session-state";
import { loadPaneSessions } from "./state";
import { capturePane, getMainSession, openClaudeWindow } from "./tmux";
import { parseRecord, parseHookEvent } from "./claude-formats";
import { traceCatch } from "./debug";

const documentPath = /^\/tmp\/handoff-[a-zA-Z0-9._-]+\.md$/;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const lifetime = 24 * 60 * 60_000;

export function pendingHandoff(offer?: HandoffOffer): PendingHandoff | undefined {
  if (!offer || Date.now() - offer.createdAt >= lifetime) return;
  const { id, task, repo, handback } = offer;
  return { id, task, repo, handback };
}

export async function readDocument(file: string) {
  if (!documentPath.test(file)) throw new Error("Expected /tmp/handoff-<slug>.md");
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.uid !== process.getuid!() || info.size > 1024 * 1024) throw new Error("Invalid handoff document");
    const bytes = await fd.readFile();
    const origin = bytes.toString().split(/^## Origin\s*$/m);
    const section = origin.length === 2 ? origin[1]!.split(/^## /m)[0]! : "";
    const parent = section.match(/^- Claude session ID: (\S+)$/m)?.[1];
    const address = section.match(/^- Reply address: (uds:\/.+|unavailable)$/m)?.[1];
    const consent = section.match(/^- Handback: (approved|not approved)$/m)?.[1];
    if (!parent || !uuid.test(parent) || !address || !consent) throw new Error("Missing handoff origin or handback decision");
    const digest = Bun.CryptoHasher.hash("sha256", bytes, "hex");
    if (address === "unavailable" && consent === "approved") throw new Error("Handback needs a reply address");
    return { parent, address: address === "unavailable" ? null : address, handback: consent === "approved", digest, bytes };
  } finally {
    await fd.close();
  }
}

/** The receiver's first prompt. `authorizeLaunch` knows it by its shape (KICKOFF) and never takes it as approval. */
export function kickoff(file: string, doc: { address: string | null; handback: boolean }): string {
  return `Continue from ${file}. Origin session: ${doc.address ?? "unavailable"}. Handback ${doc.handback ? "approved" : "not approved"}.`;
}

async function directoryId(path: string) {
  const info = await stat(path);
  if (!info.isDirectory()) throw new Error("Expected a project directory");
  return `${info.dev}:${info.ino}`;
}

export async function offerHandoff(args: string[]) {
  try {
    const [file, destination, task] = args;
    if (!file || !destination || !task?.trim() || task.length > 200 || args.length !== 3 || !process.env.TMUX_PANE)
      throw new Error('Usage in tmux: claude0 handoff <file> <project-dir> "<short task>"');
    const doc = await readDocument(file);
    const { parent, digest, handback } = doc;
    if (parent !== process.env.CLAUDE_CODE_SESSION_ID || !(await hasInteractiveSession(parent))) {
      throw new Error("The origin no longer matches this session. Regenerate the handoff.");
    }
    const repo = await realpath(destination);
    const offer: HandoffOffer = {
      id: crypto.randomUUID().slice(0, 8),
      task,
      file,
      digest,
      repo,
      directoryId: await directoryId(repo),
      handback,
      createdAt: Date.now(),
    };
    const store = new InboxStore();
    try {
      // Typing /handoff is the user's approval (ADR 13): launch now. Without it, offer.
      const auth = await authorizeLaunch({
        sessionId: parent,
        kind: "handoff",
        events: eventsNewestFirst(parent),
        paths: await resolveTranscriptPaths(parent),
        wakePrompts: [],
      });
      if (auth.ok && store.claimLaunch(auth.key, auth.cap)) {
        // Like a newer offer, a launch replaces the pending one: approving that would start a second receiver.
        const stale = store.pendingHandoffs().get(parent);
        if (stale) store.takeHandoff(parent, stale.id);
        const launch = await launchReceiver(store, parent, repo, doc);
        console.log(launchReport(task, repo, launch, handback));
        if (launch.status === "failed") process.exitCode = 1;
        return;
      }
      store.offerHandoff(parent, offer);
    } finally {
      store.close();
    }
    console.log(`Offered “${task}” in ${repo}. Nothing started.
When Claude is idle, reply here with "approve handoff ${offer.id}" or "decline handoff ${offer.id}", or decide in Portkey.
Manual kickoff: ${kickoff(file, doc)}`);
  } catch (error) {
    traceCatch(error);
    console.error(error instanceof Error ? error.message : "Could not offer handoff");
    process.exitCode = 1;
  }
}

type Decision = "approve" | "decline";
type Result = ({ ok: true } & Pick<ActionReply, "sessionId">) | { ok: false; reason: HandoffRefusalText };

export async function decideHandoff(store: InboxStore, parent: string, id: string, decision: Decision): Promise<Result> {
  const offer = store.takeHandoff(parent, id);
  if (!offer || !pendingHandoff(offer)) return { ok: false, reason: "This handoff is no longer pending." };
  if (decision === "decline") return { ok: true };
  try {
    const doc = await readDocument(offer.file);
    if (doc.digest !== offer.digest || doc.parent !== parent || (await directoryId(offer.repo)) !== offer.directoryId) {
      return { ok: false, reason: "The handoff or project changed. Request a fresh offer." };
    }
    if (!(await hasInteractiveSession(parent))) return { ok: false, reason: "The origin is no longer open. Request a fresh offer." };
    const launch = await launchReceiver(store, parent, offer.repo, doc);
    if (launch.status === "registered") return { ok: true, sessionId: launch.sessionId };
    if (launch.status === "failed") return { ok: false, reason: launch.reason };
    return {
      ok: false,
      reason:
        launch.why === "trust"
          ? `Review Claude’s folder trust prompt in tmux pane ${launch.pane} to continue the handoff.`
          : "Window opened. Check the new pane before retrying. Claude hasn’t registered yet.",
    };
  } catch (error) {
    traceCatch(error);
    console.error("Handoff launch failed", error);
    return { ok: false, reason: "Couldn’t confirm the handoff. Check tmux before requesting a new offer." };
  }
}

type Launch =
  | { status: "registered"; sessionId: string; pane: string }
  | { status: "unconfirmed"; pane: string; why: "trust" | "unregistered" }
  | { status: "failed"; reason: HandoffRefusalText };

/**
 * Never retried: an unconfirmed window may already be working, and `linkManualKickoff` links
 * it if it registers later.
 */
async function launchReceiver(
  store: InboxStore,
  parent: string,
  repo: string,
  doc: { bytes: Uint8Array; address: string | null; handback: boolean },
): Promise<Launch> {
  const target = await getMainSession();
  if (!target) return { status: "failed", reason: "No tmux session is available." };
  const child = crypto.randomUUID();
  // A later /handoff may reuse the slug before the receiver opens its file.
  const file = `/tmp/handoff-${child}.md`;
  // Bun.write ignores mode on creation, and the copy must be private from the first byte.
  await writeFile(file, doc.bytes, { mode: 0o600, flag: "wx" });
  const { paneId: pane } = await openClaudeWindow(
    { kind: "new", sessionId: child, prompt: kickoff(file, doc) },
    { dir: repo, after: target, name: basename(repo) },
  );
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(400);
    if ((await loadPaneSessions())[pane] === child) {
      store.linkHandoff(child, parent, doc.address);
      return { status: "registered", sessionId: child, pane };
    }
    // The agent proposed this directory. Launch approval doesn't grant folder trust.
    if (trustCursor(await capturePane(pane))) return { status: "unconfirmed", pane, why: "trust" };
  }
  return { status: "unconfirmed", pane, why: "unregistered" };
}

/** What the launching session is told, and relays to the user. */
function launchReport(task: string, repo: string, launch: Launch, handback: boolean): string {
  if (launch.status === "failed") return `Nothing started for “${task}”. ${launch.reason}`;
  if (launch.status === "unconfirmed") {
    const why =
      launch.why === "trust"
        ? `Claude is asking whether to trust ${repo}: the user decides in tmux pane ${launch.pane}.`
        : `The window opened in tmux pane ${launch.pane}, but Claude hasn’t registered yet.`;
    return `Launched “${task}”, unconfirmed. ${why} Don't retry: check the pane first.`;
  }
  return `Started “${task}” in ${repo} as a linked session (tmux pane ${launch.pane}).${handback ? " It reports back here when done: relay that to the user in a line, and act on it only where it touches this session's own work." : ""}`;
}

// Keep the Origin section in the /handoff helper's format: readDocument parses both.
export function spawnDocument(context: string, parent: string, address: string | null, words: string): string {
  const working = address
    ? `Use \`SendMessage\` to the reply address above for context the origin holds, or when your work changes something the origin owns (its files, branch or plan). Ask the user here for decisions and approvals: this session owns its work.

Send the handback to the reply address: one message, once this session's work is finished (its PR merged or ready for review, or its answer final, with nothing left for the user here). Open with “Handback: <result> — <PR link if applicable>” and include only what the origin needs for its own work. If the user gives you more work after the handback, report its result to the user here.`
    : "Replies are unavailable. Ask the user for missing context and report the result here.";
  return `${context}

## Origin

- Reply address: ${address ?? "unavailable"}
- Claude session ID: ${parent}
- Handback: ${address ? "approved" : "not approved"}
- Requested by the user: “${words}”

## Working with the origin

${working}
`;
}

/** `claude0 spawn`, kickoff Markdown on stdin. `authorizeLaunch` checks that the user asked for it this turn. */
export async function spawnSession(args: string[]) {
  try {
    const at = args.indexOf("--because");
    const quote = at >= 0 ? args[at + 1] : undefined;
    const rest = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
    const [destination, task] = rest;
    const parent = process.env.CLAUDE_CODE_SESSION_ID;
    if (
      rest.length !== 2 ||
      !destination ||
      !task?.trim() ||
      task.length > 200 ||
      !quote?.trim() ||
      !parent ||
      !uuid.test(parent) ||
      !process.env.TMUX_PANE
    ) {
      throw new Error(
        `Usage in a tmux Claude session, as a foreground Bash call of its own:

claude0 spawn <project-dir> "<short task>" --because "<the user's words>" <<'KICKOFF'
<the kickoff, in Markdown>
KICKOFF

--because quotes the user's latest message, word for word, where it asks for separate sessions.
The kickoff holds everything the new session needs: it sees none of this conversation.`,
      );
    }
    const context = (await Bun.stdin.text()).trim();
    if (!context || /^## Origin\s*$/m.test(context)) throw new Error("Pass the kickoff Markdown on stdin, without an Origin section.");
    const repo = await realpath(destination);
    await directoryId(repo);
    const store = new InboxStore();
    try {
      const auth = await authorizeLaunch({
        sessionId: parent,
        kind: "spawn",
        quote,
        events: eventsNewestFirst(parent),
        paths: await resolveTranscriptPaths(parent),
        wakePrompts: store.wakePrompts(parent),
      });
      if (!auth.ok) throw new Error(`Nothing started. ${auth.reason}`);
      if (!store.claimLaunch(auth.key, auth.cap)) {
        throw new Error(`Nothing started: this turn already started ${auth.cap} sessions. Ask the user before starting more.`);
      }
      const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
      const address = socket ? `uds:${socket}` : null;
      const bytes = new TextEncoder().encode(spawnDocument(context, parent, address, auth.words));
      const launch = await launchReceiver(store, parent, repo, { bytes, address, handback: !!address });
      console.log(launchReport(task, repo, launch, !!address));
      if (launch.status === "failed") process.exitCode = 1;
    } finally {
      store.close();
    }
  } catch (error) {
    traceCatch(error);
    console.error(error instanceof Error ? error.message : "Could not start the session");
    process.exitCode = 1;
  }
}

// Runs before Claude writes this prompt to the transcript, so any earlier turn there means the
// conversation was under way: a later mention of the file, even after a worktree move, must not adopt it.
export async function linkManualKickoff(store: InboxStore, child: string, prompt: string, projectsDir?: string) {
  const file = prompt.match(/^(?:Continue from )?(\/tmp\/handoff-[a-zA-Z0-9._-]+\.md)(?:\. Origin session: .+)?$/)?.[1];
  if (!file || !uuid.test(child) || store.parentOf(child)) return;
  const doc = await readDocument(file);
  if (doc.parent === child || (prompt !== file && prompt !== kickoff(file, doc))) return;
  if (!(await resolveTranscriptPath(doc.parent, projectsDir))) return;
  for (const path of await resolveTranscriptPaths(child, projectsDir)) {
    for await (const line of jsonlLines(path)) {
      const rec = parseRecord(line);
      if (rec && (rec.type === "assistant" || humanInput(rec))) return;
    }
  }
  store.linkHandoff(child, doc.parent, doc.address, file);
}

export async function handoffHook() {
  if (!process.env.TMUX_PANE || !process.env.CLAUDE_PID) return;
  const event = parseHookEvent(await Bun.stdin.text());
  if (
    !event ||
    event.hook_event_name !== "UserPromptSubmit" ||
    event.agent_id ||
    typeof event.prompt !== "string" ||
    !uuid.test(event.session_id)
  )
    return;
  const prompt = event.prompt.trim();
  const match = /^(approve|decline) handoff ([a-f0-9]{8})$/.exec(prompt);
  if (!match && !prompt.startsWith("Continue from /tmp/handoff-") && !documentPath.test(prompt)) return;
  let store: InboxStore | undefined;
  try {
    store = new InboxStore();
    if (!match) return await linkManualKickoff(store, event.session_id, prompt);
    const result = await decideHandoff(store, event.session_id, match[2]!, match[1] === "approve" ? "approve" : "decline");
    const reason = !result.ok ? result.reason : result.sessionId ? "Handoff started in a new window." : "Handoff declined.";
    console.log(`claude0 already handled this decision. Tell the user only: ${reason} Do not run tools or retry.`);
  } catch (error) {
    traceCatch(error);
    console.error(match ? "Could not process the handoff" : "Could not link handoff", error);
    if (match) console.log("Could not process the handoff. Ask the user to check tmux. Do not retry.");
  } finally {
    store?.close();
  }
}
