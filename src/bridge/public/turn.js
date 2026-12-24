import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { attachedFileNames, compactSummaryBody, stripAttachmentPrefix } from "/message-text.js";
import { fmtGap } from "/time-ago.js";
import { editedPath, relPath, toolLabel } from "/tool-label.js";
import { html, md } from "./markup.js";
import { anchorFold, bubbleWidth, transcript } from "./state.js";
import { commandBody, EDIT_TOOLS, turnMarkerText } from "./transcript.js";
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
 */

export const BASH_CLAMP_LINES = 8;
// Output is literal text, never markdown.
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

// The color names Claude Code gives teammates.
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

// The preview for an agent-message report, which carries no summary.
/** @param {string} body */
function firstLine(body) {
  const line = (body.split("\n").find((l) => l.trim()) || "").trim();
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}

// A missing summary alone doesn't make an idle ping: agent-message reports carry none but are real
// content.
export const isIdlePing = (/** @type {TeammateMessage} */ m) => !m.summary && /"type"\s*:\s*"idle_notification"/.test(m.body);

// A background agent reports under its hex agentId, so show its description. A named teammate
// ("ux") matches no agentId and keeps its name.
export const senderName = (/** @type {TeammateMessage} */ msg) =>
  ((transcript.value && transcript.value.subagents) || []).find((a) => a.agentId === msg.id)?.description || msg.id;

// The toggle covers the byline and summary only, so selecting text in an open body can't collapse
// it. Reports are agent prose: markdown, with the same trust as assistant output.
/** @param {{ msg: TeammateMessage, at?: string }} props */
function TeammateRow({ msg, at }) {
  const [open, setOpen] = useState(false);
  const tint = (msg.color && TM_COLORS[msg.color]) || "var(--muted)";
  let body = msg.body;
  let isJson = false;
  // Most bodies are prose: parse only one that opens like JSON.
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

// An Agent call's `description` is the string Claude Code writes to the agent's meta.json. Two
// agents with the same one: the first match wins.
/** @param {string | undefined} description */
function agentFor(description) {
  const list = (transcript.value && transcript.value.subagents) || [];
  return description ? list.find((a) => a.description === description) || null : null;
}

/** @param {number} secs */
export function fmtElapsed(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** @param {boolean} on */
export function useTick(on) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

// True inside a Worked step (report.js `Step`), where a call draws as a plain row.
export const StepRows = createContext(false);

// The session's in-flight call draws live, then becomes the finished chip in place. Success says
// nothing. In an Edit or Read chip the dir shrinks and the basename never does: the filename must
// survive any width.
/** @param {{ b: ToolUse, at: string | undefined }} props */
function ToolChip({ b, at }) {
  const [open, setOpen] = useState(false);
  /** @type {ToolInput} */
  const input = b.input || {};
  const name = b.name || "tool";
  const t = transcript.value;
  const rawPath = editedPath(input);
  const path = relPath(rawPath, t?.cwd);
  const isEdit = (EDIT_TOOLS.has(name) || name === "Read") && !!path;
  const agent = name === "Agent" ? agentFor(input.description) : null;
  const live = !!(t && t.pendingTool && t.pendingTool.toolUseId === b.id && !b.result);
  useTick(live && !!at);
  const res = b.result;
  const rows = useContext(StepRows);
  const byDesc = rows && name === "Bash" && !!input.description;
  const arg = byDesc ? input.description : toolLabel(input, t?.cwd, !isEdit);
  const details = [];
  if (byDesc) details.push(input.command || "");
  else if (input.description && input.description !== arg) details.push(input.description);
  // An Edit's or Read's success line ("file updated") says nothing: show only its error.
  const showRes = res && (!res.ok || !isEdit) && res.head;
  const elapsed = live && at ? fmtElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))) : "";
  const mark = rows ? "" : "▸ "; // a step's call card already says these are calls
  const cls = `tool${isEdit ? " edit" : ""}${open ? " open" : ""}${live ? " live" : ""}${byDesc ? " desc" : ""}${res && !res.ok ? " bad" : ""}`;
  const onTap = agent ? () => openAgent(agent, (t && t.subagents) || []) : () => setOpen(!open);
  // The argument (or an edit's dir) is the one part that ellipsizes, so the failure notice, timer
  // and chevron are never clipped.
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

// `stamp`: show when a peer message arrived. The newest reply's wake has no line of its own.
/** @param {{ turn: TranscriptTurn, upCount: number, canCode: boolean, stamp?: boolean }} props */
export function Turn({ turn, upCount, canCode, stamp = false }) {
  if (turn.compactSummary) return html`<${CompactRow} turn=${turn} />`;

  // Not a rewind checkpoint, so long-press only copies.
  if (turn.command) {
    // Single-line template: .bubble is pre-wrap, so template newlines would render.
    return html`<div class="turn">
      <div class="bubble user" ...${lpProps(lpStartCopyOnly(turn.command))}>${commandBody(turn.command)}</div>
    </div>`;
  }

  // Unlike a slash command, a bash turn is a rewind checkpoint (Claude's picker lists it), so it
  // gets the full long-press.
  if (turn.bash) {
    return html`<${BashTurn} bash=${turn.bash} upCount=${upCount} canCode=${canCode} />`;
  }

  // Another session's message, not typed by the human: never a user bubble, no long-press. An idle
  // ping is plumbing, so a turn's pings share one dim line.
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

  // Notices and interrupt markers aren't typed messages: a dim line, never a user bubble.
  if (turn.taskNotice) return html`<div class="turn"><div class="sysline">↳ ${turn.taskNotice}</div></div>`;
  const marker = turnMarkerText(turn);
  if (marker) {
    return html`<div class="turn"><div class="sysline">⊘ ${marker.replace(/^\[|\]$/g, "")}</div></div>`;
  }

  const role = turn.role === "user" ? "user" : "assistant";
  const els = [];
  // Claude Code records a user turn's caption before its images; an attachment send shows its
  // images first while it's sending, so landing keeps that order.
  const blocks = turn.content || [];
  const ordered = role === "user" ? [...blocks.filter((b) => b.type === "image"), ...blocks.filter((b) => b.type !== "image")] : blocks;
  for (const b of ordered) {
    if (b.type === "image") {
      els.push(
        b.ref ? html`<${TranscriptImage} key=${imageSrc(b.ref)} src=${imageSrc(b.ref)} />` : html`<div class="imgmark">🖼 image</div>`,
      );
      continue;
    }
    // Captions arrive prefixed with "[Image #N]" and "[File: <path>]": strip them for display only,
    // long-press and rewind need the raw text.
    if (b.type === "text" && role === "user") {
      for (const name of attachedFileNames(b.text)) els.push(html`<div class="imgmark">📎 ${name}</div>`);
    }
    const shown = b.type === "text" ? (role === "user" ? stripAttachmentPrefix(b.text) : b.text) : "";
    if (b.type === "text" && shown && shown.trim()) {
      // User text stays literal: it's what you typed.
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
      // An answered question draws as question and answer. An unanswered, declined or unparseable
      // one has no `qa` and keeps the chip.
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

// Each in-flight call → when this client first saw it, since `pendingTool` carries no start time.
// Capped so the map can't grow forever.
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
// Stands in for a running call whose record hasn't reached the thread, until ToolChip takes over in
// place. Never Allow/Deny: the call needs no decision.
/** @param {{ tool: import("../../types").PendingToolCall }} props */
export function RunningTool({ tool }) {
  const detail = toolLabel(tool, transcript.value?.cwd);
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

// The change reads in percents of the session's window, or in tokens when the window is unknown, as
// for an archived session (docs/portkey.md).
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
  // Closing puts the card back where it was opened from.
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

// The context window in tokens, or null when unknown.
function windowSize() {
  return (transcript.value && transcript.value.contextWindow) || null;
}

/**
 * Percents of the window. `at`: where autocompaction fires (Claude Code's `autoCompactWindow`).
 * @param {number | undefined} pre @param {number | undefined} post @param {number | null} size
 */
function gauge(pre, post, size) {
  if (pre == null || !size) return null;
  const at = transcript.value && transcript.value.autoCompactWindow;
  const of = (/** @type {number} */ n) => Math.min(100, (n * 100) / size);
  return { pre: of(pre), post: post != null ? of(post) : null, at: at && at < size ? of(at) : null };
}

/** @param {{ g: { pre: number, post: number | null, at: number | null } }} props */
function ContextBar({ g }) {
  return html`<div class="compact-bar">
    <span class="compact-pre" style=${`width:${g.pre}%`}></span>
    ${g.post != null && html`<span class="compact-post" style=${`width:max(4px, ${g.post}%)`}></span>`}
    ${g.at != null && html`<span class="compact-at" style=${`left:${g.at}%`}></span>`}
  </div>`;
}

// No bar: one fill beside a ticking clock reads as progress, and nothing moves until the summary
// lands. The line holds the bar's height, so landing doesn't move the card. `since`: epoch ms, or
// absent for no time yet.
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

// Drawn only when no live tool chip is up: its pulsing dot already says it's working. `since` is
// lastPromptAt, so the time covers the whole turn. A compaction shows CompactingRow instead:
// lastPromptAt predates it.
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
