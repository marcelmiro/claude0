/**
 * Transcript parsing — resolved conversational history only.
 *
 * Reads a Claude Code JSONL transcript into ordered `TranscriptTurn`s. Per A5 (test/fixtures/SCHEMA.md), conversational records have a
 * top-level `type` of `user` | `assistant`; everything else (mode, permission-mode,
 * last-prompt, ai-title, system, file-history-snapshot, …) is meta and dropped —
 * EXCEPT a `queued_command` prompt attachment, which is a real human message consumed
 * mid-turn (see `isQueuedPromptAttachment`) and maps to a `queued` user turn, and the
 * `compact_boundary` system record, whose metadata `parseActiveBranch` puts on the summary turn.
 * A record nests an Anthropic `message` whose `content` is either a string
 * (→ one text block) or an array of blocks.
 *
 * SCOPE (A3, same file): pending interactions are NOT here — a tool awaiting approval has no
 * record until resolved. Pending data comes from the PreToolUse hook's
 * event log (`hook-events.ts`).
 *
 * Tolerant by contract: unknown keys ignored, a truncated/half-written final line
 * is dropped (per-line try/parse). Forward-compat with claude minor versions.
 */

// Re-export so the contract test can import these from "./transcript".
export type { TranscriptBlock, TranscriptTurn } from "../types";
import type { CompactInfo, RecordBlock, RecordContent, ToolUseResult, TranscriptBlock, TranscriptRecord, TranscriptTurn } from "../types";
import { unwrapPastedContent } from "./pasted-content";
import { parseRecord } from "./claude-formats";
import { isRecord } from "./parse";
import { traceCatch } from "./debug";

/**
 * Slash-command runner records (`/compact`, `/clear`, …). Claude Code emits these
 * as `user` turns wrapped in reserved tags and renders them as a command pill, not
 * raw text. The one naming the command becomes a `command` turn; we drop the rest so the
 * transcript shows conversation, not the plumbing.
 */
const LOCAL_COMMAND_META = /^\s*<(?:local-command-[a-z]+|command-name|command-message|command-args|command-contents)>/;

/**
 * Async-subagent completion reports. When a background `Agent`/Task finishes, Claude
 * Code injects a `<task-notification>…</task-notification>` block as a `user` record and
 * renders it as a system notification, NOT a user message. Its text never shows, so a session
 * that fans out to background agents doesn't read as the user posting walls of subagent
 * output: a turn-end one becomes a `taskNotice` marker turn, a mid-turn one is dropped.
 */
const TASK_NOTIFICATION = /^\s*<task-notification>/;

/**
 * `!cmd` bash passthrough. Claude Code writes two ADJACENT `user` records: the command
 * (`<bash-input>cmd</bash-input>`) and its output (`<bash-stdout>…</bash-stdout>
 * <bash-stderr>…</bash-stderr>` — both tags observed on every record, stderr empty
 * included, but the parser must not depend on that shape). `recordToTurn` maps the
 * input to a `bash` turn and the output to a fold marker; `foldBashTurns` merges the
 * marker into the preceding command turn so the pair renders as one turn.
 */
const BASH_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/;
const BASH_OUTPUT_OPEN = /^\s*<bash-(?:stdout|stderr)>/;

/**
 * Claude-teams mailbox delivery: a teammate session's message injected into this
 * transcript as a `user` record — "Another Claude session sent a message:" followed by
 * one or more tagged blocks and a trailing trust-boundary boilerplate. Three wrappers
 * exist: `<teammate-message teammate_id= color= [summary=]>` (mailbox deliveries),
 * `<agent-message from=>` (direct agent reports — no color or summary attributes) and
 * `<cross-session-message from= [hop-chain=] from-name= from-mode=>` (another top-level
 * session on this machine; `from` is its socket path, `from-name` the readable sender).
 * Gate on the injected PREFIX, not the tag alone: a user pasting a quoted teammate
 * block mid-message must keep rendering as their own text. The summary lives either as
 * a `summary` attribute on the tag or as a `summary` field in a JSON payload
 * (idle_notification records use the latter).
 */
const TEAMMATE_PREFIX = /^\s*Another Claude session sent a message:/;
const DELIVERY_TAG = "teammate-message|agent-message|cross-session-message";
const TEAMMATE_MESSAGE = new RegExp(`<(${DELIVERY_TAG})\\b([^>]*)>([\\s\\S]*?)</\\1>`, "g");
// A direct report delivered with no prefix at all: the record is exactly one tagged block
// (observed for `SendMessage` to "main" from a named subagent, and for every peer-session
// message on the input queue: its `queue-operation` and its mid-turn `queued_command`
// attachment). Nothing surrounds the tag, so a pasted quote — which sits inside the
// user's own prose — still can't match.
const BARE_DELIVERY = new RegExp(`^\\s*<(${DELIVERY_TAG})\\b[^>]*>[\\s\\S]*</\\1>\\s*$`);
const DELIVERY_OPENING = new RegExp(`^\\s*<(${DELIVERY_TAG})\\b`);

/** Text that opens like another session's message, one cut short of its closing tag included. */
export function opensDelivery(text: string): boolean {
  return TEAMMATE_PREFIX.test(text) || DELIVERY_OPENING.test(text);
}

/** The line Claude Code writes as a `user` record when you stop a turn ("[Request interrupted by user…]"). */
export function isInterruptText(text: string): boolean {
  return text.startsWith("[Request interrupted by user");
}

/** Harness-injected teams delivery (prefixed, or a bare tagged block) — never the user's own text. */
export function isTeammateDelivery(text: string): boolean {
  return TEAMMATE_PREFIX.test(text) || BARE_DELIVERY.test(text);
}

/**
 * A subagent's `SubagentHandback` report reaches its parent as an `<agent-message>` whose
 * body is a trust-boundary paragraph ending "The report follows:", then the report with
 * every line indented two spaces. Returns the bare report, or null for any other body.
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

/** Parse a teams delivery's tagged blocks; null when it isn't one, or holds no whole tag. */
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

/** Internal pre-fold turn: `bashOutput` marks an output record and never leaves this module. */
interface FoldableTurn extends TranscriptTurn {
  bashOutput?: { stdout: string; stderr: string };
}

/** A record's `toolUseResult` in its object form, the one carrying named fields. */
export function toolUseResultObject(record: TranscriptRecord): Exclude<ToolUseResult, string | unknown[]> | undefined {
  const result = record.toolUseResult;
  return typeof result === "object" && !Array.isArray(result) ? result : undefined;
}

/**
 * A message sent while the session is mid-turn sits in Claude Code's input queue. When
 * it is consumed MID-turn (inside a tool loop — the common case) it never becomes a
 * `user` record: the queue logs a `remove` op and the message lands on the active branch
 * as a `queued_command` attachment (the next assistant record parents onto its uuid).
 * Gate on `commandMode === "prompt"` — that is the human-typed kind; `task-notification`
 * attachments are background-task plumbing and must stay dropped. (`origin.kind` is NOT
 * the gate: some prompt-mode records in real history lack `origin` entirely.)
 *
 * Exported as THE gate for this record kind.
 */
export function isQueuedPromptAttachment(record: TranscriptRecord): boolean {
  return record.type === "attachment" && record.attachment?.type === "queued_command" && record.attachment.commandMode === "prompt";
}

/**
 * Convert a conversational record (`type` of `user`/`assistant`) to a `TranscriptTurn`,
 * or null when it carries no visible content (pure local-command plumbing). A genuinely
 * empty turn (no blocks to begin with) is preserved as `{ content: [] }`.
 *
 * `isMeta` records (e.g. the `Base directory for this skill: …` injection a skill launch
 * adds as a `user` turn) are hidden by the terminal; we drop them too so they don't show
 * as user bubbles.
 */
function recordToTurn(record: TranscriptRecord): FoldableTurn | null {
  const turn = recordToTurnBody(record);
  if (turn && typeof record.timestamp === "string" && record.timestamp) turn.at = record.timestamp;
  const turnIndex = record.turnPosition?.turnIndex;
  if (turn && typeof turnIndex === "number") turn.turnIndex = turnIndex;
  return turn;
}

/**
 * Notices and peer messages delivered together start ONE Claude turn, and only the batch's
 * last record carries `turnPosition`: copy its `turnIndex` back onto the unlabelled
 * deliveries right before it, so each notice belongs to the turn it started. A batch is
 * written within milliseconds (24ms observed); a notice written seconds or more before the
 * next labelled record started no turn (a subagent's completion notice landing after its
 * hand-back already ran one), and labelling it would date that turn from the notice.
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

/**
 * A `queued_command` prompt's text, unwrapped. Claude writes the prompt as a string, or as
 * content blocks when the message carries images (text blocks joined, images skipped).
 */
export function queuedPromptText(prompt: RecordContent | undefined): string {
  if (typeof prompt === "string") return unwrapPastedContent(prompt);
  if (!Array.isArray(prompt)) return "";
  return unwrapPastedContent(prompt.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n"));
}

/** One record as the turn it renders as, before folding: which kind of turn a record is gets
 *  decided here, for the thread, for search and for `humanInput` (`core/human-input.ts`). */
export function recordToTurnBody(record: TranscriptRecord): FoldableTurn | null {
  if (isQueuedPromptAttachment(record)) {
    const prompt = record.attachment?.prompt;
    const text = queuedPromptText(prompt);
    if (!text || LOCAL_COMMAND_META.test(text) || TASK_NOTIFICATION.test(text)) return null;
    // A teams delivery consumed mid-turn from the input queue is still a teammate
    // message, not something the user queued — render it as a teammate turn. `queued`
    // stays set: like any attachment it is absent from Claude's /rewind picker.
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
    // The one meta shape we surface: a queue-consumed teams delivery lands as an
    // isMeta user record (turn-end deliveries arrive non-meta; a peer session's
    // message is always meta). Everything else meta stays hidden. `queued` because
    // Claude's /rewind picker lists no isMeta record.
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

  // An executed slash command's runner record (`<command-name>…`): map to a command turn
  // instead of dropping it — the terminal echoes the command as your prompt line; dropping
  // it made a command sent from the phone look lost. Output/caveat records (`<local-command-*>`)
  // carry no <command-name> and stay dropped below. A runner record is a user record that
  // opens with a <command-*> tag; prose quoting the tag elsewhere stays prose.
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

  // `!cmd` bash passthrough records (see BASH_INPUT above). Only `user` records carry them.
  if (record.type === "user") {
    // A queued slash command dequeued at turn end is written first as its bare text, with
    // no <command-name> — and a queued /compact stays the last turn for the whole
    // compaction. Same command turn as its runner record. ("/tmp/x …" isn't a command.)
    if (blocks.length === 1 && /^\/[\w:.-]+(\s|$)/.test(joined.trim())) {
      return { role: "user", content: [], command: joined.trim() };
    }
    // A background task finishing while the session is idle starts a turn with no prompt:
    // keep a marker so the phone starts a turn there (docs/portkey.md § The thread as
    // reports). One finishing mid-turn arrives as a queued attachment, dropped above.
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
      // Extract each tag independently — don't assume both are present.
      const stdout = joined.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/)?.[1] ?? "";
      const stderr = joined.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/)?.[1] ?? "";
      return { role: "user", content: [], bashOutput: { stdout, stderr } };
    }

    // Teams mailbox delivery (see TEAMMATE_PREFIX above) → a teammate turn, one entry
    // per tagged block. The surrounding boilerplate is plumbing and dropped.
    const teammate = parseTeammateDelivery(joined);
    if (teammate) return { role: "user", content: [], teammate };
  }

  const visible = blocks.filter((b) => !(b.type === "text" && (LOCAL_COMMAND_META.test(b.text) || TASK_NOTIFICATION.test(b.text))));
  if (visible.length === 0 && blocks.length > 0) return null;

  // "No response requested." is a sentinel the terminal suppresses, in both its forms:
  // the harness writes it as a synthetic assistant record (model "<synthetic>") to close
  // a dangling user leaf on resume, and the model itself replies with it when a turn
  // needs no answer (e.g. after a `!` command's output). Drop it so neither renders as
  // a real assistant bubble.
  const only = visible[0];
  if (record.type === "assistant" && visible.length === 1 && only?.type === "text" && only.text.trim() === "No response requested.") {
    return null;
  }

  // The post-compaction summary is a `user` record carrying the entire summary as its text.
  // Flag it so the UI labels it a "continued from compacted summary" divider rather than a
  // giant user bubble — the branch literally originated from a compact here.
  if (record.isCompactSummary) return { role, content: visible, compactSummary: true };

  return { role, content: visible };
}

/**
 * The prose a record contributes to search (ADR 36): the text blocks of a user prompt
 * (queued ones included) or an assistant reply, by the same visibility rules as the
 * transcript — "" for tool traffic, thinking, commands, `!` bash, teammate deliveries
 * and compaction summaries. Interrupt markers ("[Request interrupted by user…]") are
 * events, not prose: indexed, they made "request" or "interrupted" match most sessions.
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
 * Merge each bash output marker into its immediately-preceding bash command turn.
 * An orphan output (no preceding command — e.g. a branch walk clipped the input) is
 * dropped; a command with no following output keeps empty stdout/stderr (killed
 * mid-command). Markers never survive this pass.
 */
function foldBashTurns(turns: FoldableTurn[]): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  for (const turn of turns) {
    if (turn.bashOutput) {
      const prev = out[out.length - 1];
      // Guard on still-empty output so a stray second output record can't clobber a
      // previously-folded pair.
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

/** Parse a raw JSONL transcript into ordered turns (oldest first), in file order. */
export function parseTranscript(raw: string | string[]): TranscriptTurn[] {
  const turns: FoldableTurn[] = [];
  for (const line of typeof raw === "string" ? raw.split("\n") : raw) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (!record) continue; // truncated/half-written line — drop it
    const turn = recordToTurn(record);
    if (turn) turns.push(turn);
  }
  return labelBatches(foldBashTurns(turns));
}

/**
 * Parse a raw JSONL transcript into the turns of its ACTIVE conversation branch only.
 *
 * Claude Code's JSONL is a tree, not a linear log: a rewind or edit-and-resend appends a
 * NEW branch (its first record's `parentUuid` points back at an earlier message) while the
 * abandoned branch's records stay in the file. The terminal renders only the active branch
 * — the path from the latest leaf back to the root — so a linear read (`parseTranscript`)
 * shows abandoned-branch and subagent (`isSidechain`) turns the user never committed.
 *
 * Reconstruct that path: index records by `uuid`, take the LAST non-sidechain
 * conversational record as the active leaf (Claude writes the live tip last), then walk
 * `parentUuid` to the root and reverse to oldest-first. Sidechain turns fall out naturally
 * (they branch off the main line and are never ancestors of the main leaf); we also skip
 * any sidechain record defensively. A broken parent link (missing uuid) just stops the
 * walk, yielding the deepest intact suffix rather than crashing. With `liveSince` (the
 * live process's start, epoch ms), prompts an interrupt auto-submitted off-branch are
 * spliced back in (`withInterruptSubmissions`).
 */
export function parseActiveBranch(raw: string | string[], liveSince: number | null = null): TranscriptTurn[] {
  const byId = new Map<string, TranscriptRecord>();
  // File-scan position per uuid, plus the mainline (leaf-eligible) uuids in file order —
  // the recovery anchors for a compact_boundary whose logical parent link dangles.
  const scanIndex = new Map<string, number>();
  const mainline: { uuid: string; idx: number }[] = [];
  const children = new Map<string, TranscriptRecord[]>(); // parentUuid → child records, file order
  const summaryByTip = new Map<string, TranscriptRecord>(); // pre-compaction tip uuid → the summary written over it
  let sawConversational = false;
  let idx = 0;
  for (const line of typeof raw === "string" ? raw.split("\n") : raw) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (!record) continue; // truncated/half-written line — drop it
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
    // A queued-prompt attachment is leaf-eligible too: between its `remove` op and the
    // next assistant append it IS the deepest node of the active branch — without this
    // the just-consumed message would vanish from the transcript for one poll cycle.
    if ((conversational || isQueuedPromptAttachment(record)) && !record.isSidechain && typeof record.uuid === "string") {
      mainline.push({ uuid: record.uuid, idx }); // newest wins — the active tip is written last
    }
  }
  const leaf = mainline[mainline.length - 1]?.uuid ?? null;

  // Pre-tree logs (no `uuid` on any conversational record) carry no branch to rebuild —
  // fall back to the linear read so they still render rather than coming back empty.
  if (!leaf && sawConversational) return parseTranscript(raw);

  const chain: TranscriptRecord[] = [];
  const seen = new Set<string>();
  for (let id: string | null = leaf; id && !seen.has(id);) {
    const record = byId.get(id);
    if (!record) break;
    seen.add(id);
    if (!record.isSidechain) chain.push(record);
    // A compact_boundary is a tree root (`parentUuid` null) that continues the conversation
    // through `logicalParentUuid` — without it every turn before the compaction is lost.
    id =
      typeof record.parentUuid === "string"
        ? record.parentUuid
        : typeof record.logicalParentUuid === "string"
          ? record.logicalParentUuid
          : null;
    // Claude Code can link a `/compact` to the pre-compaction tip instead of its summary
    // (seen on a freshly forked session). They share a promptId; a prompt typed after
    // rewinding to that tip has its own, and stays off the compaction.
    const summary = id === null ? undefined : summaryByTip.get(id);
    if (summary?.uuid && summary.promptId && summary.promptId === record.promptId && !seen.has(summary.uuid)) id = summary.uuid;
    // Claude Code sometimes writes a compact_boundary whose `logicalParentUuid` exists
    // nowhere on disk (observed on a real manual /compact: the phantom uuid vs. the
    // `/compact` command record it should have referenced). The conversation logically
    // continued through the compaction, so splice to the newest mainline record written
    // BEFORE the boundary in file order — the true pre-compact tip — instead of silently
    // truncating everything earlier. Only a boundary gets this recovery: an arbitrary
    // dangling parent still stops the walk (deepest intact suffix).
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
  chain.reverse(); // walked leaf→root; emit oldest-first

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
 * Fold the `/compact` that asked for a compaction into its summary turn, so the thread
 * reads as one event. Claude Code writes the command record AFTER the summary (stamped
 * with its earlier submit time), and a `/compact` queued behind a running turn also as
 * bare text BEFORE the boundary — left alone, the summary renders above the command that
 * caused it and the command shows twice. Replies the compaction kept verbatim sit between
 * the two, stamped before the summary.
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
 * Escape on a running tool auto-submits the queued messages, but Claude Code (2.1.327)
 * writes them as a chain hanging off the interrupted tool_use — a sibling of the rejected
 * tool_result — so the parent walk never meets them, though the model answers them and the
 * terminal and /rewind list them. Splice them in after the interrupt marker. Gated on that
 * exact shape (marker right after the tool_result, prompts written within 2s of it): a
 * rewound branch's abandoned prompt is also an off-branch child of a mainline record.
 * Only while the process that wrote them still runs (`liveSince`: its start, epoch ms) —
 * a resume rebuilds from the parent chain and drops them from Claude's own conversation.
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

/** An assistant record's reply text, its text blocks joined; "" for any other record, a subagent's included. */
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

/** The text of the last assistant turn that has any text content, else undefined. */
export function lastAssistantMessage(turns: TranscriptTurn[]): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.role !== "assistant") continue;
    const text = turn.content
      .filter((b): b is Extract<TranscriptBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    if (text) return text;
  }
  return undefined;
}

/** Map one raw content block (at `index` in record `uuid`) to a typed `TranscriptBlock`, or null if unknown. */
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
      // Drop the (large base64) source — keep a marker plus where to read it back from
      // (`readTranscriptImage`, core/transcript-image.ts).
      return uuid ? { type: "image", ref: `${uuid}/${index}` } : { type: "image" };
    default:
      return null; // unknown block type — drop
  }
}
