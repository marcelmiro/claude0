// One transcript turn and its parts: bubbles, tool chips, bash and teammate
// rows, and the running and compacting rows.
import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { attachedFileNames, compactSummaryBody, stripAttachmentPrefix } from "/message-text.js";
import { html, md } from "./markup.js";
import { anchorFold, bubbleWidth, compactVariant, transcript } from "./state.js";
import { commandBody, EDIT_TOOLS, editedPath, turnMarkerText } from "./transcript.js";
import { parseTokenCount } from "./session-format.js";
import { openAgent } from "./data.js";
import { assistantTap, lpProps, lpStart, lpStartAsst, lpStartCopyOnly } from "./press.js";
import { imageSrc, TranscriptImage } from "./images.js";

// A folded `!` bash turn: right-aligned peach mono command bubble, then the output as a
// full-width rail — stdout mint (clamped at 8 lines behind a tap-to-expand row), stderr
// red after it. Output is literal text, never markdown. Empty output renders nothing
// (killed mid-command, or a genuinely silent command).
export const BASH_CLAMP_LINES = 8;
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
function firstLine(body) {
  const line = (body.split("\n").find((l) => l.trim()) || "").trim();
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}

function TeammateRow({ msg }) {
  const [open, setOpen] = useState(false);
  const tint = TM_COLORS[msg.color] || "var(--muted)";
  let body = msg.body;
  let isJson = false;
  try {
    body = JSON.stringify(JSON.parse(msg.body), null, 2);
    isJson = true;
  } catch {}
  // A background agent's report is addressed from its hex agentId — byline it with the
  // agent's description instead. Named teammates ("ux") match no agentId and keep their name.
  const agent = ((transcript.value && transcript.value.subagents) || []).find((a) => a.agentId === msg.id);
  return html`<div class="tm-bubble" style=${`border-left-color:${open ? tint : "var(--border)"}`}>
    <div class="tm-head" onClick=${() => setOpen(!open)}>
      <div class="tm-byline"><span style=${`color:${tint}`}>🤝 ${(agent && agent.description) || msg.id}</span><span class="tm-chev">${open ? "▾" : "▸"}</span></div>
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
function agentFor(description) {
  const list = (transcript.value && transcript.value.subagents) || [];
  return description ? list.find((a) => a.description === description) || null : null;
}

// Seconds → "42s" / "3m 07s" / "1h 12m" for the running-tool timer.
export function fmtElapsed(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// Re-render once a second while mounted (the live chip's elapsed timer).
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
function relPath(p, t) {
  if (!p) return p;
  if (t && t.cwd && p.startsWith(t.cwd + "/")) return p.slice(t.cwd.length + 1);
  return p.replace(/^\/Users\/[^/]+\//, "~/");
}

/**
 * The one-line label a tool call reads as: its command, else the path (skipped by an Edit or
 * Read chip, which draws the path itself), pattern, skill, description, url, query.
 * Takes a tool_use input or the hook's pending call (`filePath`).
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

function ToolChip({ b, at }) {
  const [open, setOpen] = useState(false);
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
export function fmtGap(ms) {
  const d = new Date(ms);
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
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
export function Turn({ turn, upCount, canCode }) {
  // Post-compaction summary (with the /compact that asked for it folded in by the parser):
  // one quiet divider row, not a giant user bubble. Tap reveals the summary verbatim.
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
    // Idle = a bare idle_notification ping without a lifted summary. "No summary" alone
    // isn't enough: agent-message reports carry no summary attribute but are real content.
    const isIdle = (m) => !m.summary && /"type"\s*:\s*"idle_notification"/.test(m.body);
    const reports = turn.teammate.filter((m) => !isIdle(m));
    const idle = turn.teammate.filter(isIdle);
    return html`<div class="turn">
      ${reports.map((m, i) => html`<${TeammateRow} key=${i} msg=${m} />`)}
      ${
        idle.length > 0 &&
        html`<div class="tm-idle">
        ${idle.map(
          (m, i) => html`<span style=${`color:${TM_COLORS[m.color] || "var(--dim)"}`}>${m.id}</span>${i < idle.length - 1 ? ", " : ""}`,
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
              onClick=${(e) => assistantTap(e, b.text)}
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
const liveSeen = new Map();
function liveSince(toolUseId) {
  if (!toolUseId) return null;
  if (!liveSeen.has(toolUseId)) {
    if (liveSeen.size >= 50) liveSeen.delete(liveSeen.keys().next().value);
    liveSeen.set(toolUseId, Date.now());
  }
  return liveSeen.get(toolUseId);
}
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

// A finished compaction as a divider: "compacted · 82% → 9%" — how full the context was
// before and after, over the window the statusline reports (the same percent the dock
// shows); token counts when there's no statusline to size against (an archived session).
function CompactRow({ turn }) {
  const [open, setOpen] = useState(false);
  const openTop = useRef(0);
  const c = turn.compact || {};
  const sl = transcript.value && transcript.value.statusline;
  const size = sl ? parseTokenCount(sl.split(" • ")[0].split("/")[1] || "") : null;
  const k = (n) => `${Math.round(n / 1000)}k`;
  const sized = c.preTokens != null && c.postTokens != null;
  const change = !sized
    ? ""
    : size
      ? `${Math.round((c.preTokens * 100) / size)}% → ${Math.round((c.postTokens * 100) / size)}%`
      : `${k(c.preTokens)} → ${k(c.postTokens)}`;
  const args = c.command ? c.command.replace(/^\/compact\s*/, "") : "";
  const details = [
    args && `/compact ${args}`,
    sized && `${k(c.preTokens)} → ${k(c.postTokens)} tokens`,
    c.durationMs != null && `took ${fmtElapsed(Math.round(c.durationMs / 1000))}`,
  ].filter(Boolean);
  const text = compactSummaryBody(
    (turn.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n\n"),
  );
  // Open, the divider pins at the top (CSS); closing puts it back where it was opened from,
  // like the Worked fold (anchorFold).
  const toggle = (/** @type {MouseEvent} */ e) => {
    const el = /** @type {HTMLElement} */ (e.currentTarget);
    if (!open) openTop.current = el.getBoundingClientRect().top;
    anchorFold(el, open ? openTop.current : undefined);
    setOpen(!open);
  };
  const v = compactVariant.value;
  const title = c.trigger === "auto" ? "Auto-compacted" : "Compacted";
  const took = c.durationMs != null ? `took ${fmtElapsed(Math.round(c.durationMs / 1000))}` : "";
  const panel =
    open &&
    html`<div class="compact-panel">
      ${details.length > 0 && html`<div class="compact-meta">${details.join(" · ")}</div>`}
      <div class="md" dangerouslySetInnerHTML=${{ __html: md(text) }}></div>
    </div>`;
  if (v === "B")
    return html`<div class="compact-row-wrap cv-wrap">
      <div class="cv-card" role="button" onClick=${toggle}>
        <div class="cv-head">
          <span class="cv-icon">↻</span><span class="cv-title">${title}</span>
          <span class="cv-change">${change}</span><span class=${`chev${open ? " open" : ""}`}></span>
        </div>
        <div class="cv-sub">Claude continues from a summary</div>
      </div>
      ${panel}
    </div>`;
  if (v === "C") {
    const next = nextStep(text);
    return html`<div class="compact-row-wrap cv-wrap cv-chapter">
      <div class="cv-ch-head" role="button" onClick=${toggle}>
        <span class="cv-ch-title">↻ ${title}</span><span class="cv-change">${change}</span>
      </div>
      ${next && html`<div class="cv-ch-k">Picks up with</div><div class="cv-ch-next">${next}</div>`}
      <div class="cv-ch-more" role="button" onClick=${toggle}>${open ? "Hide the summary" : "Read the summary"}</div>
      ${panel}
    </div>`;
  }
  if (v === "D") {
    const g = gauge(c.preTokens, c.postTokens, size);
    const r = (/** @type {number} */ n) => `${Math.max(1, Math.round(n))}%`;
    return html`<div class=${`compact-row-wrap cv-wrap${open ? " open" : ""}`}>
      <div class="cvg">
        <div class="cvg-top" role="button" aria-expanded=${open} onClick=${toggle}>
          <div class="cvg-head">
            <span class="cvg-icon">↻</span><span class="cvg-title">${title}</span>
            ${g && g.post != null && html`<span class="cvg-nums">${r(g.pre)} → <b>${r(g.post)}</b></span>`}
            <span class=${`chev${open ? " open" : ""}`}></span>
          </div>
          <div class="cvg-gauge">
            ${g && html`<${Gauge} g=${g} />`}
            ${args && html`<div class="cvg-args"><span class="cmdname">/compact</span> ${args}</div>`}
          </div>
        </div>
        ${open && html`<div class="cvg-body md" dangerouslySetInnerHTML=${{ __html: md(text) }}></div>`}
      </div>
    </div>`;
  }
  return html`<div class=${`compact-row-wrap${open ? " open" : ""}`}>
    <button class="compact-row" aria-expanded=${open} onClick=${toggle}>
      <span class="compact-rule"></span>
      <span class="compact-label">↻ ${c.trigger === "auto" ? "auto-compacted" : "compacted"}${change && ` · ${change}`}</span>
      <span class="compact-rule"></span>
    </button>
    ${panel}
  </div>`;
}

// PROTOTYPE: the summary's "Next Step" section (every real summary has one), as plain text.
/** @param {string} text */
function nextStep(text) {
  const m = text.match(/(?:^|\n)[ \t]*(?:\d+\.\s*)?\**\s*(?:Optional )?Next Steps?\s*\**:?\**[ \t]*\n([\s\S]*?)(?=\n[ \t]*\d+\.\s+\**[A-Z]|$)/i);
  const body = m ? m[1] : text;
  return body
    .split("\n")
    .map((l) => l.replace(/^[\s>*-]+/, "").replace(/[*`_]/g, "").trim())
    .filter((l) => l && !/:$/.test(l))
    .join(" ");
}

// PROTOTYPE: context fill before and after as percent of the model's window (the statusline's
// denominator, so the numbers match the dock's pill), plus where autocompaction fires: the
// bridge would read Claude Code's `autoCompactWindow` setting; the fixture carries it.
/** @param {number | undefined} pre @param {number | undefined} post @param {number | null} size */
function gauge(pre, post, size) {
  if (pre == null || !size) return null;
  const at = transcript.value && /** @type {any} */ (transcript.value).compactAt;
  const pct = (/** @type {number} */ n) => Math.min(100, (n * 100) / size);
  return { pre: pct(pre), post: post != null ? pct(post) : null, at: at && at < size ? pct(at) : null };
}

// PROTOTYPE: the bar and its one-line legend, shared by the landed and live cards so a landing
// swaps fills without moving anything.
/** @param {{ g: { pre: number, post: number | null, at: number | null } }} props */
function Gauge({ g }) {
  return html`<div class="cvg-bar">
    <span class="cvg-pre" style=${`width:${g.pre}%`}></span>
    ${g.post != null && html`<span class="cvg-post" style=${`width:max(4px, ${g.post}%)`}></span>`}
    ${g.at != null && html`<span class="cvg-at" style=${`left:${g.at}%`}></span>`}
  </div>`;
}

// A compaction in flight: the same divider in mint with a stopwatch. m:ss on tabular
// digits keeps the label's width fixed while it ticks (no reflow); no animation — the
// ticking time is the liveness. `since` (epoch ms) absent → no time yet.
export function CompactingRow({ since }) {
  useTick(since != null);
  const secs = since != null ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : null;
  const time = secs != null ? ` · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "";
  const v = compactVariant.value;
  const clock = secs != null ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "";
  const sl = transcript.value && transcript.value.statusline;
  if (v === "B")
    return html`<div class="cv-wrap"><div class="cv-card live">
      <div class="cv-head"><span class="ldot"></span><span class="cv-title">Compacting</span><span class="cv-change">${clock}</span></div>
      <div class="cv-sub">Claude is summarizing the conversation to continue from</div>
    </div></div>`;
  if (v === "C")
    return html`<div class="cv-wrap cv-chapter live">
      <div class="cv-ch-head"><span class="cv-ch-title">↻ Compacting…</span><span class="cv-change">${clock}</span></div>
      <div class="cv-ch-next">Claude is writing the summary it will pick up from.</div>
    </div>`;
  if (v === "D") {
    // No bar while it runs: one fill beside a ticking clock reads as progress, and nothing
    // here changes until the summary lands. The line holds the bar row's height, so landing
    // swaps the line for the bar without moving the card.
    const used = sl ? parseTokenCount(sl.split(" • ")[0].split("/")[0] || "") : null;
    return html`<div class="cv-wrap"><div class="cvg live"><div class="cvg-top">
      <div class="cvg-head">
        <span class="ldot"></span><span class="cvg-title">Compacting</span><span class="cvg-nums">${clock}</span>
      </div>
      <div class="cvg-gauge"><div class="cvg-live-line">
        ${used != null ? `Summarizing ${Math.round(used / 1000)}k tokens` : "Summarizing the conversation"}
      </div></div>
    </div></div></div>`;
  }
  return html`<div class="compact-row live">
    <span class="compact-rule"></span>
    <span class="compact-label">↻ compacting${time}</span>
    <span class="compact-rule"></span>
  </div>`;
}

// The turn-level working indicator. Only rendered when no live tool chip is up (a chip
// with a pulsing dot IS the working indicator — two at once said the same thing twice);
// this covers the thinking/writing stretches between tool calls. Elapsed counts from
// lastPromptAt — the prompt that started the turn — so a glance answers "quick reply or
// long haul?". A compaction shows CompactingRow instead: lastPromptAt predates it.
export function Working({ since }) {
  const start = since ? Date.parse(since) : NaN;
  useTick(!isNaN(start));
  const elapsed = isNaN(start) ? "" : fmtElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
  // Dots go last so their animation never pushes the elapsed time sideways.
  return html`<div class="typing">
    working${elapsed && html`<span class="elapsed"> · ${elapsed}</span>`}<span class="dots"></span>
  </div>`;
}
