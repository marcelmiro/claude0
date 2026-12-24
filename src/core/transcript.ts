/**
 * Transcript parsing: what was said and done, never what is pending. A tool awaiting approval has
 * no record until it is resolved (A3 in test/fixtures/SCHEMA.md); pending calls come from the hook
 * event log (`hook-events.ts`).
 */

import type { CompactInfo, RecordBlock, RecordContent, ToolUseResult, TranscriptBlock, TranscriptRecord, TranscriptTurn } from "../types";
import { unwrapPastedContent } from "./pasted-content";
import { parseRecord } from "./claude-formats";
import { isRecord } from "./parse";
import { traceCatch } from "./debug";

/**
 * The tags Claude Code wraps a slash command's records in. The record naming the command becomes a
 * `command` turn; the rest are dropped.
 */
const LOCAL_COMMAND_META = /^\s*<(?:local-command-[a-z]+|command-name|command-message|command-args|command-contents)>/;

/**
 * A background agent or task finishing, which Claude Code writes as a `user` record. One at a
 * turn's end becomes a `taskNotice` marker turn; one mid-turn is dropped.
 */
const TASK_NOTIFICATION = /^\s*<task-notification>/;

/**
 * `!cmd` leaves two adjacent `user` records: the command, then its output
 * (`<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`). `foldBashTurns` merges them into
 * one turn.
 */
const BASH_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/;
const BASH_OUTPUT_OPEN = /^\s*<bash-(?:stdout|stderr)>/;

/**
 * Another session's message, written into this transcript as a `user` record: this prefix, one or
 * more tagged blocks, then boilerplate. The tags:
 * - `<teammate-message teammate_id= color= [summary=]>`: teams mailbox; the summary can be in a
 *   JSON body instead
 * - `<agent-message from=>`: a direct agent report
 * - `<cross-session-message from= from-name= …>`: another top-level session; `from` is its socket
 *   path, `from-name` its readable name
 * Match the prefix, not a tag alone: a user pasting a quoted block must keep rendering as their own
 * text.
 */
const TEAMMATE_PREFIX = /^\s*Another Claude session sent a message:/;
const DELIVERY_TAG = "teammate-message|agent-message|cross-session-message";
const TEAMMATE_MESSAGE = new RegExp(`<(${DELIVERY_TAG})\\b([^>]*)>([\\s\\S]*?)</\\1>`, "g");
// A delivery can also come with no prefix, as exactly one tagged block (a subagent's `SendMessage`
// to "main", and every peer session's message on the input queue). A quote pasted into the user's
// own prose still can't match.
const BARE_DELIVERY = new RegExp(`^\\s*<(${DELIVERY_TAG})\\b[^>]*>[\\s\\S]*</\\1>\\s*$`);
const DELIVERY_OPENING = new RegExp(`^\\s*<(${DELIVERY_TAG})\\b`);

/** True for one cut short of its closing tag too. */
export function opensDelivery(text: string): boolean {
  return TEAMMATE_PREFIX.test(text) || DELIVERY_OPENING.test(text);
}

/** The line Claude Code writes as a `user` record when you stop a turn. */
export function isInterruptText(text: string): boolean {
  return text.startsWith("[Request interrupted by user");
}

export function isTeammateDelivery(text: string): boolean {
  return TEAMMATE_PREFIX.test(text) || BARE_DELIVERY.test(text);
}

/**
 * A subagent's `SubagentHandback` report reaches its parent as an `<agent-message>`: a paragraph
 * ending "The report follows:", then the report with every line indented two spaces. Null for any
 * other body.
 */
const HANDBACK_FRAME = /^\[Subagent hand-back\][^\n]*The report follows:\n/;
function handbackReport(body: string): string | null {
  const frame = body.match(HANDBACK_FRAME);
  if (!frame) return null;
  return body
    .slice(frame[0].length)
    .split("\n")
    .map((l) => l.replace(/^ {2}/, ""))
    .join("\n")
    .trim();
}

/** Null when it isn't a delivery, or holds no whole tag. */
function parseTeammateDelivery(text: string): TranscriptTurn["teammate"] | null {
  if (!isTeammateDelivery(text)) return null;
  const msgs: NonNullable<TranscriptTurn["teammate"]> = [];
  for (const m of text.matchAll(TEAMMATE_MESSAGE)) {
    const attrs = m[2]!;
    const body = m[3]!.trim();
    let summary = attrs.match(/summary="([^"]*)"/)?.[1] ?? "";
    if (!summary) {
      try {
        const payload = JSON.parse(body);
        if (isRecord(payload) && typeof payload.summary === "string") summary = payload.summary;
      } catch (err) {
        traceCatch(err);
      } // non-JSON payload — no summary to lift
    }
    msgs.push({
      id: attrs.match(/(?:teammate_id|from-name)="([^"]*)"/)?.[1] ?? attrs.match(/from="([^"]*)"/)?.[1] ?? "teammate",
      color: attrs.match(/color="([^"]*)"/)?.[1],
      summary,
      body: handbackReport(body) ?? body,
    });
  }
  return msgs.length ? msgs : null;
}

/** `bashOutput` marks an output record for `foldBashTurns` to merge. */
interface FoldableTurn extends TranscriptTurn {
  bashOutput?: { stdout: string; stderr: string };
}

export function toolUseResultObject(record: TranscriptRecord): Exclude<ToolUseResult, string | unknown[]> | undefined {
  const result = record.toolUseResult;
  return typeof result === "object" && !Array.isArray(result) ? result : undefined;
}

/**
 * A message sent mid-turn waits in Claude Code's input queue. Consumed inside a tool loop, it never
 * becomes a `user` record: it lands on the active branch as a `queued_command` attachment, which
 * the next assistant record parents onto.
 * `commandMode` "prompt" is the human-typed kind. Don't test `origin.kind`: some of those records
 * have no `origin`.
 */
export function isQueuedPromptAttachment(record: TranscriptRecord): boolean {
  return record.type === "attachment" && record.attachment?.type === "queued_command" && record.attachment.commandMode === "prompt";
}

/** Null when the record holds nothing to show. A turn that never had any blocks stays, with empty content. */
function recordToTurn(record: TranscriptRecord): FoldableTurn | null {
  const turn = recordToTurnBody(record);
  if (turn && typeof record.timestamp === "string" && record.timestamp) turn.at = record.timestamp;
  const turnIndex = record.turnPosition?.turnIndex;
  if (turn && typeof turnIndex === "number") turn.turnIndex = turnIndex;
  return turn;
}

/**
 * Notices and peer messages delivered together start one Claude turn, and only the batch's last
 * record carries `turnPosition`: copy its `turnIndex` back onto the deliveries right before it. A
 * batch is written within milliseconds. A notice written seconds or more earlier started no turn (a
 * subagent's completion notice landing after its hand-back already ran one), and labelling it would
 * date that turn from the notice.
 */
const BATCH_MS = 2000;
function labelBatches<T extends TranscriptTurn>(turns: T[]): T[] {
  for (let i = turns.length - 1; i > 0; i--) {
    const label = turns[i]!.turnIndex;
    if (label === undefined) continue;
    for (let j = i - 1; j >= 0; j--) {
      const t = turns[j]!;
      if (t.role !== "user" || t.turnIndex !== undefined || !(t.taskNotice || t.teammate)) break;
      if (Date.parse(turns[j + 1]!.at ?? "") - Date.parse(t.at ?? "") > BATCH_MS) break;
      t.turnIndex = label;
    }
  }
  return turns;
}

/** Claude writes the prompt as content blocks when the message carries images; those are skipped here. */
export function queuedPromptText(prompt: RecordContent | undefined): string {
  if (typeof prompt === "string") return unwrapPastedContent(prompt);
  if (!Array.isArray(prompt)) return "";
  return unwrapPastedContent(prompt.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n"));
}

/**
 * Decides which kind of turn a record is, for the thread, for search and for `humanInput`
 * (`core/human-input.ts`).
 */
export function recordToTurnBody(record: TranscriptRecord): FoldableTurn | null {
  if (isQueuedPromptAttachment(record)) {
    const prompt = record.attachment?.prompt;
    const text = queuedPromptText(prompt);
    if (!text || LOCAL_COMMAND_META.test(text) || TASK_NOTIFICATION.test(text)) return null;
    // A delivery taken from the input queue mid-turn. `queued` stays set: like any attachment, it
    // is absent from Claude's /rewind picker.
    const attachedTeammate = parseTeammateDelivery(text);
    if (attachedTeammate) return { role: "user", content: [], queued: true, teammate: attachedTeammate };
    const images = Array.isArray(prompt)
      ? prompt.flatMap((b, i) => {
          const block = b?.type === "image" ? toBlock(b, record.uuid, i) : null;
          return block ? [block] : [];
        })
      : [];
    return { role: "user", content: [{ type: "text", text }, ...images], queued: true };
  }
  const role = record.type === "user" ? "user" : record.type === "assistant" ? "assistant" : null;
  if (!role) return null;
  const content = record.message?.content;
  if (record.isMeta) {
    // The one meta record shown: a delivery taken from the queue, or a peer session's message.
    // `queued`, because Claude's /rewind picker lists no isMeta record.
    if (record.type === "user") {
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((b) => b?.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
      const metaTeammate = parseTeammateDelivery(text);
      if (metaTeammate) return { role: "user", content: [], queued: true, teammate: metaTeammate };
    }
    return null;
  }

  const raw: TranscriptBlock[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : Array.isArray(content)
        ? content.map((b, i) => toBlock(b, record.uuid, i)).filter((b): b is TranscriptBlock => b !== null)
        : [];
  const blocks = record.type === "user" ? raw.map((b) => (b.type === "text" ? { ...b, text: unwrapPastedContent(b.text) } : b)) : raw;

  // A slash command's runner record. It must open with a <command-*> tag: prose quoting one
  // elsewhere stays prose. The command's output and caveat records have no <command-name> and are
  // dropped below.
  const joined = blocks
    .filter((b): b is Extract<TranscriptBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const name =
    record.type === "user" && /^\s*<command-/.test(joined) ? joined.match(/<command-name>([^<]+)<\/command-name>/)?.[1]?.trim() : undefined;
  if (name) {
    const args = joined.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
    return { role, content: [], command: args ? `${name} ${args}` : name };
  }

  if (record.type === "user") {
    // A queued slash command is first written as its bare text, with no <command-name>, and a
    // queued /compact stays the last turn for the whole compaction. ("/tmp/x …" isn't a command.)
    if (blocks.length === 1 && /^\/[\w:.-]+(\s|$)/.test(joined.trim())) {
      return { role: "user", content: [], command: joined.trim() };
    }
    // A background task finishing while the session is idle starts a turn with no prompt, so the
    // thread needs a marker there (docs/portkey.md § The thread as reports). One finishing mid-turn
    // arrives as a queued attachment, dropped above.
    if (TASK_NOTIFICATION.test(joined)) {
      // Claude Code XML-escapes the summary.
      const summary = joined
        .match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
        ?.replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&")
        .trim();
      const turn: FoldableTurn = { role: "user", content: [], taskNotice: summary || "Background task finished" };
      if (/<status>(?:failed|stopped)<\/status>/.test(joined)) turn.taskFailed = true;
      return turn;
    }
    const input = joined.match(BASH_INPUT);
    if (input) {
      return { role: "user", content: [], bash: { command: input[1]!.trim(), stdout: "", stderr: "" } };
    }
    if (BASH_OUTPUT_OPEN.test(joined)) {
      // Don't assume both tags are present.
      const stdout = joined.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/)?.[1] ?? "";
      const stderr = joined.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/)?.[1] ?? "";
      return { role: "user", content: [], bashOutput: { stdout, stderr } };
    }

    const teammate = parseTeammateDelivery(joined);
    if (teammate) return { role: "user", content: [], teammate };
  }

  const visible = blocks.filter((b) => !(b.type === "text" && (LOCAL_COMMAND_META.test(b.text) || TASK_NOTIFICATION.test(b.text))));
  if (visible.length === 0 && blocks.length > 0) return null;

  // The terminal hides this line. Claude Code writes it to close a dangling user record on resume,
  // and the model replies with it when a turn needs no answer (after a `!` command's output).
  const only = visible[0];
  if (record.type === "assistant" && visible.length === 1 && only?.type === "text" && only.text.trim() === "No response requested.") {
    return null;
  }

  if (record.isCompactSummary) return { role, content: visible, compactSummary: true };

  return { role, content: visible };
}

/**
 * The prose a record adds to search (ADR 36). Interrupt markers are left out: indexed, they made
 * "request" or "interrupted" match most sessions.
 */
export function recordProse(record: TranscriptRecord | null): string {
  if (!record || typeof record !== "object") return "";
  const turn = recordToTurnBody(record);
  if (!turn || turn.command || turn.bash || turn.bashOutput || turn.teammate || turn.compactSummary) return "";
  return turn.content
    .filter((b): b is Extract<TranscriptBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .filter((t) => !(turn.role === "user" && isInterruptText(t)))
    .join("\n");
}

/**
 * An output with no command before it (a branch walk can cut the command off) is dropped. A command
 * killed before its output keeps empty strings.
 */
function foldBashTurns(turns: FoldableTurn[]): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  for (const turn of turns) {
    if (turn.bashOutput) {
      const prev = out[out.length - 1];
      // Only into an empty one, so a stray second output record can't overwrite the first.
      if (prev?.bash && !prev.bash.stdout && !prev.bash.stderr) {
        prev.bash.stdout = turn.bashOutput.stdout;
        prev.bash.stderr = turn.bashOutput.stderr;
      }
      continue;
    }
    out.push(turn);
  }
  return out;
}

/** Every turn in file order, abandoned branches included. */
export function parseTranscript(raw: string | string[]): TranscriptTurn[] {
  const turns: FoldableTurn[] = [];
  for (const line of typeof raw === "string" ? raw.split("\n") : raw) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (!record) continue;
    const turn = recordToTurn(record);
    if (turn) turns.push(turn);
  }
  return labelBatches(foldBashTurns(turns));
}

/**
 * The turns of the active conversation branch only.
 * Claude Code's JSONL is a tree: a rewind or an edit-and-resend appends a new branch, whose first
 * record's `parentUuid` points back at an earlier message, and the abandoned records stay in the
 * file. The terminal shows only the path from the newest leaf, written last, back to the root.
 * A parent that isn't in the file ends the walk, keeping the turns after it. With `liveSince` (the
 * live process's start, epoch ms), prompts an interrupt submitted off-branch are put back
 * (`withInterruptSubmissions`).
 */
export function parseActiveBranch(raw: string | string[], liveSince: number | null = null): TranscriptTurn[] {
  const byId = new Map<string, TranscriptRecord>();
  // Each uuid's place in the file, and the uuids that can be a leaf in file order: how a
  // compact_boundary with a missing logical parent finds its way back.
  const scanIndex = new Map<string, number>();
  const mainline: { uuid: string; idx: number }[] = [];
  const children = new Map<string, TranscriptRecord[]>(); // parentUuid → child records, file order
  const summaryByTip = new Map<string, TranscriptRecord>(); // pre-compaction tip uuid → the summary written over it
  let sawConversational = false;
  let idx = 0;
  for (const line of typeof raw === "string" ? raw.split("\n") : raw) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (!record) continue;
    idx++;
    if (typeof record.uuid === "string") {
      byId.set(record.uuid, record);
      scanIndex.set(record.uuid, idx);
      if (typeof record.parentUuid === "string" && !record.isSidechain) {
        const siblings = children.get(record.parentUuid);
        if (siblings) siblings.push(record);
        else children.set(record.parentUuid, [record]);
        const tip = record.isCompactSummary && byId.get(record.parentUuid)?.logicalParentUuid;
        if (tip) summaryByTip.set(tip, record);
      }
    }
    const conversational = record.type === "user" || record.type === "assistant";
    if (conversational) sawConversational = true;
    // A queued prompt can be the leaf too: until the next assistant record it is the newest one on
    // the branch, and without it the message would vanish from the transcript for one poll.
    if ((conversational || isQueuedPromptAttachment(record)) && !record.isSidechain && typeof record.uuid === "string") {
      mainline.push({ uuid: record.uuid, idx });
    }
  }
  const leaf = mainline[mainline.length - 1]?.uuid ?? null;

  // Logs whose records have no `uuid` have no tree to walk.
  if (!leaf && sawConversational) return parseTranscript(raw);

  const chain: TranscriptRecord[] = [];
  const seen = new Set<string>();
  for (let id: string | null = leaf; id && !seen.has(id);) {
    const record = byId.get(id);
    if (!record) break;
    seen.add(id);
    if (!record.isSidechain) chain.push(record);
    // A compact_boundary has a null `parentUuid`; the conversation before it hangs off
    // `logicalParentUuid`.
    id =
      typeof record.parentUuid === "string"
        ? record.parentUuid
        : typeof record.logicalParentUuid === "string"
          ? record.logicalParentUuid
          : null;
    // Claude Code can link a `/compact` to the pre-compaction tip instead of its summary (seen on a
    // freshly forked session). The two share a promptId; a prompt typed after rewinding to that tip
    // has its own, and stays off the compaction.
    const summary = id === null ? undefined : summaryByTip.get(id);
    if (summary?.uuid && summary.promptId && summary.promptId === record.promptId && !seen.has(summary.uuid)) id = summary.uuid;
    // A compact_boundary's `logicalParentUuid` can name a uuid that is nowhere on disk (seen on a
    // manual /compact). Go on from the newest mainline record written before the boundary, or every
    // earlier turn is lost. Only a boundary gets this: any other missing parent ends the walk.
    if (record.subtype === "compact_boundary" && (id === null || !byId.has(id))) {
      const boundaryIdx = scanIndex.get(record.uuid ?? "") ?? Infinity;
      id = null;
      for (let i = mainline.length - 1; i >= 0; i--) {
        const m = mainline[i]!;
        if (m.idx < boundaryIdx && !seen.has(m.uuid)) {
          id = m.uuid;
          break;
        }
      }
    }
  }
  chain.reverse();

  const turns: FoldableTurn[] = [];
  let boundary: CompactInfo | null = null; // the compact_boundary awaiting its summary turn
  for (const record of withInterruptSubmissions(chain, children, liveSince)) {
    if (record.subtype === "compact_boundary") {
      boundary = compactInfo(record.compactMetadata);
      continue;
    }
    const turn = recordToTurn(record);
    if (!turn) continue;
    if (turn.compactSummary && boundary) {
      turn.compact = boundary;
      boundary = null;
    }
    turns.push(turn);
  }
  return labelBatches(foldCompactCommands(foldBashTurns(turns)));
}

function compactInfo(meta: TranscriptRecord["compactMetadata"]): CompactInfo {
  const info: CompactInfo = {};
  if (meta?.trigger === "manual" || meta?.trigger === "auto") info.trigger = meta.trigger;
  if (typeof meta?.preTokens === "number") info.preTokens = meta.preTokens;
  if (typeof meta?.postTokens === "number") info.postTokens = meta.postTokens;
  return info;
}

const COMPACT_COMMAND = /^\/compact(\s|$)/;

/**
 * Fold the `/compact` that asked for a compaction into its summary turn. Claude Code writes the
 * command's record after the summary (stamped with its earlier submit time), and a queued
 * `/compact` also as bare text before the boundary: unfolded, the command shows below the summary
 * it caused, or twice. Replies the compaction kept sit between the summary and the command, stamped
 * before the summary.
 */
function foldCompactCommands(turns: TranscriptTurn[]): TranscriptTurn[] {
  const isCompact = (t: TranscriptTurn | undefined): t is TranscriptTurn & { command: string } =>
    !!t?.command && COMPACT_COMMAND.test(t.command);
  const out: TranscriptTurn[] = [];
  const folded = new Set<TranscriptTurn>();
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (!turn.compactSummary) {
      if (!folded.has(turn)) out.push(turn);
      continue;
    }
    let command: string | undefined;
    const before = out.at(-1);
    if (isCompact(before)) {
      out.pop();
      command = before.command;
    }
    const kept = (t: TranscriptTurn | undefined) => !!t?.at && !!turn.at && !t.compactSummary && Date.parse(t.at) < Date.parse(turn.at);
    let next = i + 1;
    while (kept(turns[next]) && !isCompact(turns[next])) next++;
    const after = turns[next];
    if (isCompact(after)) {
      folded.add(after);
      command = after.command;
    }
    out.push(command ? { ...turn, compact: { ...turn.compact, command } } : turn);
  }
  return out;
}

/**
 * Escape on a running tool submits the queued messages, but Claude Code (2.1.327) hangs them off
 * the interrupted tool_use, beside the rejected tool_result, so the parent walk misses them
 * although the model answers them. Put them back after the interrupt marker.
 * Test for that exact shape (marker right after the tool_result, prompts written within 2s of it):
 * a rewound branch's abandoned prompt is an off-branch child of a mainline record too.
 * Only while the process that wrote them still runs (`liveSince`): a resume rebuilds from the
 * parent chain and drops them from Claude's own conversation.
 */
function withInterruptSubmissions(
  chain: TranscriptRecord[],
  children: Map<string, TranscriptRecord[]>,
  liveSince: number | null,
): TranscriptRecord[] {
  const onChain = new Set(chain.map((r) => r.uuid));
  const out: TranscriptRecord[] = [];
  for (let i = 0; i < chain.length; i++) {
    const marker = chain[i]!;
    out.push(marker);
    const toolResult = chain[i - 1];
    if (!isInterruptMarker(marker) || !toolResult || !isToolResult(toolResult)) continue;
    if (typeof toolResult.parentUuid !== "string") continue;
    const markerAt = Date.parse(marker.timestamp ?? "");
    if (liveSince === null || !(markerAt >= liveSince)) continue;
    for (const root of children.get(toolResult.parentUuid) ?? []) {
      for (let r: TranscriptRecord | undefined = root; r && !onChain.has(r.uuid); r = children.get(r.uuid ?? "")?.[0]) {
        if (r.type === "attachment") continue;
        const prompt = r.type === "user" && !r.isMeta && typeof r.message?.content === "string";
        if (!prompt || !(Math.abs(markerAt - Date.parse(r.timestamp ?? "")) < 2000)) break;
        out.push(r);
      }
    }
  }
  return out;
}

function isToolResult(record: TranscriptRecord): boolean {
  const content = record.message?.content;
  return record.type === "user" && Array.isArray(content) && content.some((b) => b?.type === "tool_result");
}

function isInterruptMarker(record: TranscriptRecord): boolean {
  const content = record.message?.content;
  return (
    record.type === "user" &&
    Array.isArray(content) &&
    content.some((b) => b?.type === "text" && typeof b.text === "string" && isInterruptText(b.text))
  );
}

export function assistantText(record: TranscriptRecord): string {
  if (record.type !== "assistant" || record.isSidechain === true) return "";
  const content = record.message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
    .join("\n")
    .trim();
}

function toBlock(block: RecordBlock, uuid: string | undefined, index: number): TranscriptBlock | null {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text ?? "" };
    case "thinking":
      return { type: "thinking", text: block.thinking ?? "" };
    case "tool_use":
      return { type: "tool_use", id: block.id ?? "", name: block.name ?? "", input: block.input };
    case "tool_result":
      return { type: "tool_result", tool_use_id: block.tool_use_id ?? "", content: block.content, is_error: block.is_error };
    case "image":
      // The base64 source is too large to ship: `readTranscriptImage` (core/transcript-image.ts)
      // reads it back by this ref.
      return uuid ? { type: "image", ref: `${uuid}/${index}` } : { type: "image" };
    default:
      return null;
  }
}
