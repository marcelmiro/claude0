import { constants } from "node:fs";
import { open, realpath, stat, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { InboxStore, type HandoffOffer } from "./inbox-store";
import type { ActionReply, HandoffRefusalText, PendingHandoff } from "../types";
import { jsonlLines } from "./jsonl-reader";
import { isInputRecord, resolveTranscriptPath, resolveTranscriptPaths } from "./last-turn";
import { trustCursor } from "./session-api";
import { hasInteractiveSession } from "./session-state";
import { loadPaneSessions } from "./state";
import { capturePane, getMainSession, launchClaudeWindow } from "./tmux";

const documentPath = /^\/tmp\/handoff-[a-zA-Z0-9._-]+\.md$/;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const lifetime = 24 * 60 * 60_000;

export function pendingHandoff(offer?: HandoffOffer): PendingHandoff | undefined {
  if (!offer || Date.now() - offer.createdAt >= lifetime) return;
  const { id, task, repo, handback } = offer;
  return { id, task, repo, handback };
}

async function readDocument(file: string) {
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

function kickoff(file: string, doc: { address: string | null; handback: boolean }): string {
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
      store.offerHandoff(parent, offer);
    } finally {
      store.close();
    }
    console.log(`Offered “${task}” in ${repo}. Nothing started.
When Claude is idle, reply here with "approve handoff ${offer.id}" or "decline handoff ${offer.id}", or decide in Portkey.
Manual kickoff: ${kickoff(file, doc)}`);
  } catch (error) {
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
    const target = await getMainSession();
    if (!target) return { ok: false, reason: "No tmux session is available." };
    const child = crypto.randomUUID();
    // A later /handoff may reuse the slug before the receiver opens its file.
    const file = `/tmp/handoff-${child}.md`;
    // Bun.write ignores mode on creation. The copy must be private from the first byte.
    await writeFile(file, doc.bytes, { mode: 0o600, flag: "wx" });
    const pane = await launchClaudeWindow(target, offer.repo, basename(offer.repo), child, kickoff(file, doc));
    if (!pane) throw new Error("No handoff window");
    for (let i = 0; i < 24; i++) {
      await Bun.sleep(400);
      if ((await loadPaneSessions())[pane] === child) {
        store.linkHandoff(child, parent, doc.address);
        return { ok: true, sessionId: child };
      }
      // The agent proposed this directory. Launch approval doesn't grant folder trust.
      if (trustCursor(await capturePane(pane))) {
        return { ok: false, reason: `Review Claude’s folder trust prompt in tmux pane ${pane} to continue the handoff.` };
      }
    }
    return { ok: false, reason: "Window opened. Check the new pane before retrying. Claude hasn’t registered yet." };
  } catch (error) {
    console.error("Handoff launch failed", error);
    return { ok: false, reason: "Couldn’t confirm the handoff. Check tmux before requesting a new offer." };
  }
}

// UserPromptSubmit runs before Claude appends this input. A later reference to
// the same file, even after a worktree move, must not adopt the conversation.
export async function linkManualKickoff(store: InboxStore, child: string, prompt: string, projectsDir?: string) {
  const file = prompt.match(/^(?:Continue from )?(\/tmp\/handoff-[a-zA-Z0-9._-]+\.md)(?:\. Origin session: .+)?$/)?.[1];
  if (!file || !uuid.test(child) || store.parentOf(child)) return;
  const doc = await readDocument(file);
  if (doc.parent === child || (prompt !== file && prompt !== kickoff(file, doc))) return;
  if (!(await resolveTranscriptPath(doc.parent, projectsDir))) return;
  for (const path of await resolveTranscriptPaths(child, projectsDir)) {
    for await (const line of jsonlLines(path)) {
      if (line && isInputRecord(JSON.parse(line))) return;
    }
  }
  store.linkHandoff(child, doc.parent, doc.address, file);
}

export async function handoffHook() {
  if (!process.env.TMUX_PANE || !process.env.CLAUDE_PID) return;
  const event = await Bun.stdin.json();
  if (event.hook_event_name !== "UserPromptSubmit" || event.agent_id || typeof event.prompt !== "string" || !uuid.test(event.session_id))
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
    console.error(match ? "Could not process the handoff" : "Could not link handoff", error);
    if (match) console.log("Could not process the handoff. Ask the user to check tmux. Do not retry.");
  } finally {
    store?.close();
  }
}
