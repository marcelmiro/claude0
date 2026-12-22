// One transcript turn and its parts: bubbles, tool chips, bash and teammate
// rows, and the running and compacting rows.
import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { attachedFileNames, compactSummaryBody, stripAttachmentPrefix } from "/message-text.js";
import { html, md } from "./markup.js";
import { anchorFold, bubbleWidth, transcript } from "./state.js";
import { commandBody, EDIT_TOOLS, editedPath, turnMarkerText } from "./transcript.js";
import { openAgent } from "./data.js";
import { assistantTap, lpProps, lpStart, lpStartAsst, lpStartCopyOnly } from "./press.js";
import { imageSrc, TranscriptImage } from "./images.js";
import { traceCatch } from "./trace.js";

/**
 * @typedef {import("../../types").SlimTurn} TranscriptTurn
 * @typedef {import("../../types").TranscriptPayload} TranscriptPayload
 * @typedef {import("../../types").SlimToolInput} ToolInput
 * @typedef {Extract<import("../../types").TranscriptBlock<ToolInput>, { type: "tool_use" }>} ToolUse
 * @typedef {NonNullable<TranscriptTurn["teammate"]>[number]} TeammateMessage
 * @typedef {Pick<import("../../types").ToolArgs, "command" | "description" | "file_path" | "notebook_path" | "pattern" | "skill" | "args" | "url" | "query" | "summary"> & { filePath?: string }} LabelledCall
 *   what a tool call's label reads: a tool_use input, or the hook's pending call (`filePath`)
 */

// A folded `!` bash turn: right-aligned peach mono command bubble, then the output as a
// full-width rail — stdout mint (clamped at 8 lines behind a tap-to-expand row), stderr
// red after it. Output is literal text, never markdown. Empty output renders nothing
// (killed mid-command, or a genuinely silent command).
export const BASH_CLAMP_LINES = 8;
/** @param {{ bash: NonNullable<TranscriptTurn["bash"]>, upCount: number, canCode: boolean }} props */
function BashTurn({ bash, upCount, canCode }) {
  const [expanded, setExpanded] = useState(false);
  const lines = bash.stdout ? bash.stdout.split("\n") : [];
  const clamped = !expanded && lines.length > BASH_CLAMP_LINES;
  const shown = clamped ? lines.slice(0, BASH_CLAMP_LINES).join("\n") : bash.stdout;
  return html`<div class="turn">
    <div class="bang-cmd" ...${lpProps(lpStart("!" + bash.command, upCount, canCode))}>
      <span class="glyph">!</span>${bash.command}
    </div>
    ${bash.stdout && html`<div class="bang-out"><pre>${shown}</pre></div>`}
    ${
      clamped &&
      html`<div class="bang-more" onClick=${() => setExpanded(true)}>
      … +${lines.length - BASH_CLAMP_LINES} lines
    </div>`
    }
    ${bash.stderr && html`<div class="bang-out err"><pre>${bash.stderr}</pre></div>`}
    <div class="bang-gap"></div>
  </div>`;
}

// The harness assigns each teammate a color name so multi-agent chatter scans by
// sender; map the names onto the Vesper-adjacent tokens (unknown names → muted).
/** @type {Record<string, string | undefined>} */
const TM_COLORS = {
  green: "var(--mint)",
  yellow: "var(--yellow)",
  red: "var(--red)",
  orange: "var(--peach)",
  pink: "var(--red)",
  blue: "var(--tm-blue)",
  cyan: "var(--tm-blue)",
  purple: "var(--tm-purple)",
};

// A substantive teammate message (it carries a summary): a bylined left bubble —
// colored sender id + chevron, the summary as the readable line, and the full payload
// behind the chevron. JSON bodies pretty-print; anything else renders as markdown
// (reports are agent prose, same trust level as assistant output). The toggle lives on
// the byline+summary only, so selecting text in an expanded body can't collapse it.
// Head preview for agent-message reports, which carry no summary — first non-empty
// body line, ellipsized so a long opening sentence doesn't balloon the collapsed row.
/** @param {string} body */
function firstLine(body) {
  const line = (body.split("\n").find((l) => l.trim()) || "").trim();
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}

// Idle = a bare idle_notification ping without a lifted summary. "No summary" alone
// isn't enough: agent-message reports carry no summary attribute but are real content.
export const isIdlePing = (/** @type {TeammateMessage} */ m) => !m.summary && /"type"\s*:\s*"idle_notification"/.test(m.body);

// A background agent's report is addressed from its hex agentId — byline it with the
// agent's description instead. Named teammates ("ux") match no agentId and keep their name.
export const senderName = (/** @type {TeammateMessage} */ msg) =>
  ((transcript.value && transcript.value.subagents) || []).find((a) => a.agentId === msg.id)?.description || msg.id;

/** @param {{ msg: TeammateMessage, at?: string }} props */
function TeammateRow({ msg, at }) {
  const [open, setOpen] = useState(false);
  const tint = (msg.color && TM_COLORS[msg.color]) || "var(--muted)";
  let body = msg.body;
  let isJson = false;
  // Most teammate messages are prose: parse only one that opens like a JSON object or array.
  if (/^\s*[[{]/.test(msg.body)) {
    try {
      body = JSON.stringify(JSON.parse(msg.body), null, 2);
      isJson = true;
    } catch (err) {
      traceCatch(err);
    }
  }
  return html`<div class="tm-bubble" style=${`border-left-color:${open ? tint : "var(--border)"}`}>
    <div class="tm-head" onClick=${() => setOpen(!open)}>
      <div class="tm-byline"><span style=${`color:${tint}`}>🤝 ${senderName(msg)}</span>${
        at && html`<span class="tm-at">${fmtGap(Date.parse(at))}</span>`
      }<span class="tm-chev">${open ? "▾" : "▸"}</span></div>
      <div class="tm-sum">${msg.summary || firstLine(msg.body)}</div>
    </div>
    ${
      open &&
      (isJson
        ? html`<pre class="tm-body">${body}</pre>`
        : html`<div class="tm-body md" dangerouslySetInnerHTML=${{ __html: md(body) }}></div>`)
    }
  </div>`;
}

// The subagent an Agent chip drills into: the call's `description` is the same string
// the harness writes to the agent's meta.json (a duplicate description → first match).
/** @param {string | undefined} description */
function agentFor(description) {
  const list = (transcript.value && transcript.value.subagents) || [];
  return description ? list.find((a) => a.description === description) || null : null;
}

// Seconds → "42s" / "3m 07s" / "1h 12m" for the running-tool timer.
/** @param {number} secs */
export function fmtElapsed(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// Re-render once a second while mounted (the live chip's elapsed timer).
/** @param {boolean} on */
export function useTick(on) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

// Display path for a chip: repo-relative when inside the session's cwd (a worktree's
// absolute path is all prefix noise — only the repo and filename read), else with the
// home dir shortened to ~. Display-only; tap targets keep the absolute path.
/** @param {string | undefined} p @param {TranscriptPayload | null} t */
function relPath(p, t) {
  if (!p) return p;
  if (t && t.cwd && p.startsWith(t.cwd + "/")) return p.slice(t.cwd.length + 1);
  return p.replace(/^\/(?:Users|home)\/[^/]+\//, "~/"); // a macOS or a Linux host's home
}

/**
 * The one-line label a tool call reads as: its command, else the path (skipped by an Edit or
 * Read chip, which draws the path itself), pattern, skill, description, url, query.
 * Takes a tool_use input or the hook's pending call (`filePath`).
 * @param {LabelledCall} input
 * @param {TranscriptPayload | null} t
 */
export function toolLabel(input, t, withPath = true) {
  const skill = input.skill ? `${input.skill}${input.args ? ` ${input.args}` : ""}` : "";
  const path = withPath ? relPath(editedPath(input) || input.filePath, t) : "";
  return input.command || path || input.pattern || skill || input.description || input.url || input.query || input.summary || "";
}

// One tool call → a compact chip: `▸ Name label`, one ellipsized line. Success is the
// norm and says nothing; a failed call gets a light trailing "failed". Tapping toggles the full label plus what
// came back (first line + line count); an Agent chip taps into its subagent instead.
// The chip whose call is the session's in-flight tool renders live (pulsing dot, elapsed
// since its record landed) so it turns into the finished chip in place.
// Edit/Read chips: the dir shrinks (dimmed, ellipsized) and the basename never does — the
// filename must survive any width, the same treatment as the changed-files list.
// Set by a Worked step around its calls (report.js `Step`).
export const StepRows = createContext(false);

/** @param {{ b: ToolUse, at: string | undefined }} props */
function ToolChip({ b, at }) {
  const [open, setOpen] = useState(false);
  /** @type {ToolInput} */
  const input = b.input || {};
  const name = b.name || "tool";
  const t = transcript.value;
  const rawPath = editedPath(input);
  // Display repo-relative when the file sits under the session's cwd — an absolute
  // worktree path is all prefix noise. The absolute path stays on `input` for taps.
  const path = relPath(rawPath, t);
  const isEdit = (EDIT_TOOLS.has(name) || name === "Read") && !!path;
  const agent = name === "Agent" ? agentFor(input.description) : null;
  const live = !!(t && t.pendingTool && t.pendingTool.toolUseId === b.id && !b.result);
  useTick(live && !!at);
  const res = b.result;
  // Inside a step a call is a plain row, a Bash call labelled by its description with the
  // command moved to the tap detail.
  const rows = useContext(StepRows);
  const byDesc = rows && name === "Bash" && !!input.description;
  const arg = byDesc ? input.description : toolLabel(input, t, !isEdit);
  const details = [];
  if (byDesc) details.push(input.command || "");
  else if (input.description && input.description !== arg) details.push(input.description);
  // Result line: an error always shows; a success only for tools whose output is the
  // point (an Edit's "file updated" line says nothing).
  const showRes = res && (!res.ok || !isEdit) && res.head;
  const elapsed = live && at ? fmtElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))) : "";
  const mark = rows ? "" : "▸ "; // a step's call card already says these are calls
  const cls = `tool${isEdit ? " edit" : ""}${open ? " open" : ""}${live ? " live" : ""}${byDesc ? " desc" : ""}${res && !res.ok ? " bad" : ""}`;
  const onTap = agent ? () => openAgent(agent, (t && t.subagents) || []) : () => setOpen(!open);
  // Label is a flex row: the name never shrinks, the argument (or an edit's dir) is the
  // one part that ellipsizes, and the trailing failure notice, timer and chevron never get clipped.
  let label;
  if (isEdit) {
    const slash = path.lastIndexOf("/");
    label = html`<span class="tname">${mark}${name}</span
      ><span class="tpath"
        ><span class="fl-dir">${slash >= 0 ? path.slice(0, slash + 1) : ""}</span
        ><span class="fl-base">${slash >= 0 ? path.slice(slash + 1) : path}</span></span
      >`;
  } else if (byDesc) {
    label = html`<span class="tname">${live ? html`<span class="livedot">⦿</span>` : ""}${name}</span><span class="arg">${arg}</span>`;
  } else {
    label = html`<span class="tname"
        >${live ? html`<span class="livedot">⦿</span>${rows ? "" : " "}` : mark}${name}${
          input.subagent_type && html` <span class="tsub">${input.subagent_type}</span>`
        }${input.to && html` <span class="tsub">→ ${input.to}</span>`}</span
      >${arg && html`<span class="arg">${arg}</span>`}`;
  }
  return html`<div class=${cls} onClick=${onTap}>
    <div class="tlabel">
      ${label}${res && !res.ok && html`<span class="tres">failed</span>`}${
        elapsed && html`<span class="elapsed">· ${elapsed}</span>`
      }${agent && html`<span class="tchev">›</span>`}
    </div>
    ${rows && !open && res && !res.ok && res.head && html`<div class="terr">${res.head}</div>`}
    ${open && details.length > 0 && html`<div class="tdetail">${details.join("\n")}</div>`}
    ${open && input.message && html`<div class="tdetail">${input.message}</div>`}
    ${
      open &&
      showRes &&
      html`<div class=${`tdetail${res.ok ? "" : " bad"}`}>
      ${res.head}${res.lines > 1 && html` <span class="tlines">· ${res.lines} lines</span>`}
    </div>`
    }
  </div>`;
}

// Time-gap label between turns: the clock alone today, "Yesterday 13:06", else "24/08 13:06".
// Hard-coded 24h + dd/MM like shared/wake-abs.js — locale-sensitive Intl formatting is
// deliberately not relied on in this repo (CLAUDE.md, Conventions).
/** @param {number} ms */
export function fmtGap(ms) {
  const d = new Date(ms);
  const now = new Date();
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${time}`;
}

// One conversational turn → a sequence of chat elements: text blocks become
// bubbles (user right / assistant left), tool calls become chips (ToolChip), images
// become thumbnails (TranscriptImage; a 🖼 chip when unreadable), drawn before a user
// turn's caption; thinking is omitted and tool results survive only as the summary
// folded into each chip.
// `stamp`: a peer message's card shows when it arrived (the newest reply's wake, which has no line of its own).
/** @param {{ turn: TranscriptTurn, upCount: number, canCode: boolean, stamp?: boolean }} props */
export function Turn({ turn, upCount, canCode, stamp = false }) {
  // Post-compaction summary (with the /compact that asked for it folded in by the parser):
  // one card, not a giant user bubble. Tap reveals the summary.
  if (turn.compactSummary) return html`<${CompactRow} turn=${turn} />`;

  // An executed slash command, with or without args. One rendering: a normal user bubble
  // with the command name as inline mono text, so "/loop fix the tests…" and "/compact"
  // read as the same kind of thing the user said. Not a rewind checkpoint (content is
  // empty, so isPromptTurn already excludes it) — long-press is copy-only.
  if (turn.command) {
    // Single-line template: .bubble is pre-wrap, so template newlines would render.
    return html`<div class="turn">
      <div class="bubble user" ...${lpProps(lpStartCopyOnly(turn.command))}>${commandBody(turn.command)}</div>
    </div>`;
  }

  // A `!` bash command (input + output records folded into one turn by the parser).
  // Unlike slash commands, a bash turn IS a rewind checkpoint (Claude's picker lists it),
  // so the command bubble gets the full user long-press: rewind targets the checkpoint
  // and the prefill restores the literal `!cmd` the user typed.
  if (turn.bash) {
    return html`<${BashTurn} bash=${turn.bash} upCount=${upCount} canCode=${canCode} />`;
  }

  // Teams mailbox delivery — a teammate session's message injected as a user record,
  // never a user bubble: the human didn't type it. Messages carrying a summary are
  // reports worth reading (bylined bubble); bare idle pings are plumbing, collapsed to
  // one near-invisible line per turn. No long-press handlers — no text to restore.
  if (turn.teammate) {
    const reports = turn.teammate.filter((m) => !isIdlePing(m));
    const idle = turn.teammate.filter(isIdlePing);
    return html`<div class="turn">
      ${reports.map((m, i) => html`<${TeammateRow} key=${i} msg=${m} at=${stamp ? turn.at : undefined} />`)}
      ${
        idle.length > 0 &&
        html`<div class="tm-idle">
        ${idle.map(
          (m, i) =>
            html`<span style=${`color:${(m.color && TM_COLORS[m.color]) || "var(--dim)"}`}>${m.id}</span>${i < idle.length - 1 ? ", " : ""}`,
        )}
        ${" went idle"}
      </div>`
      }
    </div>`;
  }

  // Interrupt / system markers ("[Request interrupted by user…]") render as a dim event
  // line, never a user bubble — they're not typed messages and aren't rewind checkpoints.
  if (turn.taskNotice) return html`<div class="turn"><div class="sysline">↳ ${turn.taskNotice}</div></div>`;
  const marker = turnMarkerText(turn);
  if (marker) {
    return html`<div class="turn"><div class="sysline">⊘ ${marker.replace(/^\[|\]$/g, "")}</div></div>`;
  }

  const role = turn.role === "user" ? "user" : "assistant";
  const els = [];
  // Claude Code records a user turn's caption before its images; draw attachments first, as
  // the composer stages them and an attachment send shows them while it's sending.
  const blocks = turn.content || [];
  const ordered = role === "user" ? [...blocks.filter((b) => b.type === "image"), ...blocks.filter((b) => b.type !== "image")] : blocks;
  for (const b of ordered) {
    if (b.type === "image") {
      els.push(
        b.ref ? html`<${TranscriptImage} key=${imageSrc(b.ref)} src=${imageSrc(b.ref)} />` : html`<div class="imgmark">🖼 image</div>`,
      );
      continue;
    }
    // User captions arrive prefixed with "[Image #N]" markers and "[File: <path>]" refs —
    // strip for display (🖼/📎 chips convey them; keep the raw text for long-press/rewind).
    if (b.type === "text" && role === "user") {
      for (const name of attachedFileNames(b.text)) els.push(html`<div class="imgmark">📎 ${name}</div>`);
    }
    const shown = b.type === "text" ? (role === "user" ? stripAttachmentPrefix(b.text) : b.text) : "";
    if (b.type === "text" && shown && shown.trim()) {
      // Assistant text is markdown-rendered; user text stays literal (it's what you typed).
      els.push(
        role === "assistant"
          ? html`<div
              class="bubble assistant md"
              onClick=${(/** @type {import("./markup.js").ElementEvent<MouseEvent>} */ e) => assistantTap(e, b.text)}
              ...${lpProps(lpStartAsst(b.text))}
              dangerouslySetInnerHTML=${{ __html: md(shown, bubbleWidth.value) }}
            ></div>`
          : html`<div
              class="bubble user"
              ...${lpProps(lpStart(b.text, upCount, canCode))}
            >${shown}</div>`,
      );
    } else if (b.type === "tool_use") {
      // An answered question renders as the exchange it was — the question as a muted
      // left line, the picked answer as a compact right-side bubble — instead of an
      // opaque AskUserQuestion chip. Unanswered/declined/unparseable fall back to the chip.
      if (b.qa) {
        for (const p of b.qa) {
          els.push(html`<div class="qa-q">${p.q}</div><div class="qa-a">${p.a}</div>`);
        }
      } else {
        els.push(html`<${ToolChip} b=${b} at=${turn.at} />`);
      }
    }
  }
  return els.length ? html`<div class="turn">${els}</div>` : null;
}

// In-flight tool with NO decision required (e.g. auto-approved) whose tool_use record
// hasn't reached the thread yet — a live chip standing in until ToolChip takes over in
// place. Read-only info, never Allow/Deny. Its timer counts from when this client first
// saw the call (hook events carry no timestamp); bounded so the map can't grow forever.
/** @type {Map<string, number>} */
const liveSeen = new Map();
/** @param {string} toolUseId */
function liveSince(toolUseId) {
  if (!toolUseId) return null;
  if (!liveSeen.has(toolUseId)) {
    const oldest = liveSeen.keys().next();
    if (liveSeen.size >= 50 && !oldest.done) liveSeen.delete(oldest.value);
    liveSeen.set(toolUseId, Date.now());
  }
  return liveSeen.get(toolUseId);
}
/** @param {{ tool: import("../../types").PendingToolCall }} props */
export function RunningTool({ tool }) {
  const detail = tool.command || relPath(tool.filePath, transcript.value) || tool.pattern || tool.description || "";
  const since = liveSince(tool.toolUseId);
  useTick(!!since);
  const elapsed = since ? fmtElapsed(Math.max(0, Math.floor((Date.now() - since) / 1000))) : "";
  return html`<div class="tool live">
    <div class="tlabel">
      <span class="tname"><span class="livedot">⦿</span> ${tool.name}</span>${
        detail && html`<span class="arg">${detail}</span>`
      }${elapsed && html`<span class="elapsed">· ${elapsed}</span>`}
    </div>
  </div>`;
}

// A finished compaction as a card: its title, how full the context was before → after (the
// percent the dock shows, over the session's window; token counts when it's unknown, as for an
// archived session) and a bar of the same, ticked where autocompaction fires. Tap for the
// summary; open, the card's top pins like the Worked fold's header (docs/portkey.md).
/** @param {{ turn: TranscriptTurn }} props */
function CompactRow({ turn }) {
  const [open, setOpen] = useState(false);
  const openTop = useRef(0);
  const c = turn.compact || {};
  const size = windowSize();
  const g = gauge(c.preTokens, c.postTokens, size);
  const k = (/** @type {number} */ n) => `${Math.round(n / 1000)}k`;
  const pct = (/** @type {number} */ n) => `${Math.max(1, Math.round(n))}%`;
  const change =
    g && g.post != null
      ? html`${pct(g.pre)} → <b>${pct(g.post)}</b>`
      : c.preTokens != null && c.postTokens != null
        ? html`${k(c.preTokens)} → <b>${k(c.postTokens)}</b>`
        : null;
  const args = c.command ? c.command.replace(/^\/compact\s*/, "") : "";
  const text = compactSummaryBody(
    (turn.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n\n"),
  );
  // Closing puts the card back where it was opened from, like the Worked fold (anchorFold).
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent, HTMLElement>} */ e) => {
    const el = e.currentTarget;
    if (!open) openTop.current = el.getBoundingClientRect().top;
    anchorFold(el, open ? openTop.current : undefined);
    setOpen(!open);
  };
  return html`<div class=${`compact-wrap${open ? " open" : ""}`}>
    <div class="compact-card">
      <div class="compact-top" role="button" aria-expanded=${open} onClick=${toggle}>
        <div class="compact-head">
          <span class="compact-icon">↻</span>
          <span class="compact-title">${c.trigger === "auto" ? "Auto-compacted" : "Compacted"}</span>
          ${change && html`<span class="compact-nums">${change}</span>`}
          <span class=${`chev${open ? " open" : ""}`}></span>
        </div>
        ${
          (g || args) &&
          html`<div class="compact-foot">
          ${g && html`<${ContextBar} g=${g} />`}
          ${args && html`<div class="compact-args"><span class="cmdname">/compact</span> ${args}</div>`}
        </div>`
        }
      </div>
      ${open && html`<div class="compact-body md" dangerouslySetInnerHTML=${{ __html: md(text) }}></div>`}
    </div>
  </div>`;
}

// The session's window (what the dock's percent is over); null when unknown.
function windowSize() {
  return (transcript.value && transcript.value.contextWindow) || null;
}

/**
 * A compaction's context fill as percents of the window: `pre` before, `post` after, `at`
 * where autocompaction fires (Claude Code's `autoCompactWindow` setting, when it's inside
 * the window). No window, no gauge.
 * @param {number | undefined} pre @param {number | undefined} post @param {number | null} size
 */
function gauge(pre, post, size) {
  if (pre == null || !size) return null;
  const at = transcript.value && transcript.value.autoCompactWindow;
  const of = (/** @type {number} */ n) => Math.min(100, (n * 100) / size);
  return { pre: of(pre), post: post != null ? of(post) : null, at: at && at < size ? of(at) : null };
}

// The bar: a faint fill for before, mint for after (never thinner than a sliver), the tick.
/** @param {{ g: { pre: number, post: number | null, at: number | null } }} props */
function ContextBar({ g }) {
  return html`<div class="compact-bar">
    <span class="compact-pre" style=${`width:${g.pre}%`}></span>
    ${g.post != null && html`<span class="compact-post" style=${`width:max(4px, ${g.post}%)`}></span>`}
    ${g.at != null && html`<span class="compact-at" style=${`left:${g.at}%`}></span>`}
  </div>`;
}

// A compaction in flight: the same card, its border mint and steady (like a live tool chip),
// the pulsing dot and m:ss on tabular digits. No bar: one fill beside a ticking clock reads
// as progress, and nothing here moves until the summary lands. The line holds the bar's
// height, so landing swaps line for bar without moving the card. `since` (epoch ms) absent →
// no time yet.
/** @param {{ since: number | null | undefined }} props */
export function CompactingRow({ since }) {
  useTick(since != null);
  const secs = since != null ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : null;
  const u = transcript.value && transcript.value.usage;
  const used = u ? u.tokens : null;
  return html`<div class="compact-wrap"><div class="compact-card live"><div class="compact-top">
    <div class="compact-head">
      <span class="ldot"></span><span class="compact-title">Compacting</span>
      ${secs != null && html`<span class="compact-nums">${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}</span>`}
    </div>
    <div class="compact-foot"><div class="compact-live-line">
      ${used != null ? `Summarizing ${Math.round(used / 1000)}k tokens` : "Summarizing the conversation"}
    </div></div>
  </div></div></div>`;
}

// The turn-level working indicator. Only rendered when no live tool chip is up (a chip
// with a pulsing dot IS the working indicator — two at once said the same thing twice);
// this covers the thinking/writing stretches between tool calls. Elapsed counts from
// lastPromptAt — the prompt that started the turn — so a glance answers "quick reply or
// long haul?". A compaction shows CompactingRow instead: lastPromptAt predates it.
/** @param {{ since: string | undefined }} props */
export function Working({ since }) {
  const start = since ? Date.parse(since) : NaN;
  useTick(!isNaN(start));
  const elapsed = isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
  // Dots go last so their animation never pushes the elapsed time sideways.
  return html`<div class="typing">
    working${elapsed && html`<span class="elapsed"> · ${elapsed}</span>`}<span class="dots"></span>
  </div>`;
}
