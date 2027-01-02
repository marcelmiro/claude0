import { createContext } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { attachedFiles, compactSummaryBody, stripAttachmentPrefix } from "/message-text.js";
import { fmtGap } from "/time-ago.js";
import { toolLabel, toolWord } from "/tool-label.js";
import { html, md } from "./markup.js";
import { anchorFold, bubbleWidth, transcript } from "./state.js";
import { callParts, commandBody, EDIT_TOOLS, isIdlePing, turnMarkerText } from "./transcript.js";
import { found, keptOpen } from "./find.js";
import { plural } from "./session-format.js";
import { openAgent } from "./data.js";
import { assistantTap, lpProps, lpStart, lpStartAsst, lpStartCopyOnly } from "./press.js";
import { Attached, imageSrc, TranscriptImage } from "./images.js";
import { traceCatch } from "./trace.js";
import { sendingLabel } from "/wait-state.js";

/**
 * @typedef {import("../../types").SlimTurn} TranscriptTurn
 * @typedef {import("../../types").TranscriptPayload} TranscriptPayload
 * @typedef {import("../../types").SlimToolInput} ToolInput
 * @typedef {import("./transcript.js").ToolUse} ToolUse
 * @typedef {NonNullable<TranscriptTurn["teammate"]>[number]} TeammateMessage
 */

/** Open by a tap, or because Find's match is in it. @param {string} key its `Said.open` (find.js) */
function useUnfolded(key, start = false) {
  const [own, set] = useState(/** @type {boolean | null} */ (null));
  const here = found.value?.open === key;
  useLayoutEffect(() => set((was) => (here && was === false ? null : was)), [here && found.value]); // folded by hand before
  return /** @type {const} */ ([own ?? (here || keptOpen.has(key) || start), (/** @type {boolean} */ v) => (keptOpen.delete(key), set(v))]);
}

/**
 * A command of the user's own, with what it printed inside it: the last line, and the rest under it.
 * Output is literal text, never markdown.
 * @param {{ bash: NonNullable<TranscriptTurn["bash"]>, said: string, at?: string, upCount: number, canCode: boolean }} props
 */
function BashTurn({ bash, said, at, upCount, canCode }) {
  const [open, setOpen] = useUnfolded(said);
  const printed = [bash.stdout, bash.stderr].map((s) => (s ?? "").trimEnd()).filter(Boolean);
  const lines = printed.join("\n").split("\n");
  const last = (printed[0] ?? "").split("\n").at(-1);
  const more = lines.length > 1 || (last?.length ?? 0) > 60;
  const toggle = (/** @type {import("./markup.js").ElementEvent<MouseEvent>} */ e) =>
    more && !e.target.closest(".bang-body") && setOpen(!open);
  return html`<div class="turn">
    <div class=${`bang-cmd ran${more ? " more" : ""}${open ? " open" : ""}`} data-said=${said} onClick=${toggle} ...${lpProps(lpStart({ text: "!" + bash.command, at, upCount, canCode }))}>
      <div class="bang-line"><span class="glyph">!</span>${bash.command}</div>
      ${
        printed.length > 0 &&
        html`<div class="bang-foot"><span class="grow">${open ? "" : last}</span>${more && html`<span>${plural(lines.length, "line")}</span><span class=${`chev${open ? " open" : ""}`} aria-hidden="true"></span>`}</div>`
      }
      ${open && html`<div class="bang-body">${printed.map((text, i) => html`<pre key=${i}>${text}</pre>`)}</div>`}
    </div>
  </div>`;
}

// The preview for an agent-message report, which carries no summary.
/** @param {string} body */
function firstLine(body) {
  const line = (body.split("\n").find((l) => l.trim()) || "").trim();
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}

// A background agent reports under its hex agentId, so show its description. A named teammate
// ("ux") matches no agentId and keeps its name.
export const senderName = (/** @type {TeammateMessage} */ msg) =>
  ((transcript.value && transcript.value.subagents) || []).find((a) => a.agentId === msg.id)?.description || msg.id;

// The toggle covers the byline and summary only, so selecting text in an open body can't collapse
// it. Reports are agent prose: markdown, with the same trust as assistant output.
/** @param {{ msg: TeammateMessage, said: string, at?: string }} props */
function TeammateRow({ msg, said, at }) {
  const [open, setOpen] = useUnfolded(said);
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
  return html`<div class="tm-bubble">
    <div class="tm-head" onClick=${() => setOpen(!open)}>
      <div class="grow">
        <div class="tm-byline">${senderName(msg)}${at && html`<span class="tm-at">${fmtGap(Date.parse(at))}</span>`}</div>
        <div class="tm-sum">${msg.summary || firstLine(msg.body)}</div>
      </div>
      <span class=${`chev${open ? " open" : ""}`} aria-hidden="true"></span>
    </div>
    ${
      open &&
      (isJson
        ? html`<pre class="tm-body" data-said=${said}>${body}</pre>`
        : html`<div class="tm-body md" data-said=${said} dangerouslySetInnerHTML=${{ __html: md(body) }}></div>`)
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

/** Inside a Worked step (report.js `Step`) a call draws as a plain row; one that is all the step holds is open with it. */
export const StepRows = createContext(/** @type {"" | "row" | "only"} */ (""));

// The session's in-flight call draws live, then becomes the finished chip in place. Success says
// nothing. In an Edit or Read chip the dir shrinks and the basename never does: the filename must
// survive any width.
/** @param {{ b: ToolUse, at: string | undefined }} props */
function ToolChip({ b, at }) {
  const rows = useContext(StepRows);
  const [open, setOpen] = useUnfolded(`c${b.id}`, rows === "only" && !EDIT_TOOLS.has(b.name) && b.name !== "Read");
  /** @type {ToolInput} */
  const input = b.input || {};
  const name = b.name || "tool";
  const t = transcript.value;
  const { path, isEdit, byDesc, arg, details, result } = callParts(b, t?.cwd, !!rows);
  const agent = name === "Agent" ? agentFor(input.description) : null;
  const live = !!(t && t.pendingTool && t.pendingTool.toolUseId === b.id && !b.result);
  useTick(live && !!at);
  const res = b.result;
  const elapsed = live && at ? fmtElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))) : "";
  const mark = rows ? "" : "▸ "; // in a step they are all calls
  const word = rows ? toolWord(name) : name;
  const cls = `tool${isEdit ? " edit" : ""}${open ? " open" : ""}${live ? " live" : ""}${byDesc ? " desc" : ""}${byDesc || name === "Agent" ? " words" : ""}${res && !res.ok ? " bad" : ""}`;
  const onTap = agent ? () => openAgent(agent, (t && t.subagents) || []) : () => setOpen(!open);
  // The argument (or an edit's dir) is the one part that ellipsizes, so the failure notice, timer
  // and chevron are never clipped.
  let label;
  if (isEdit) {
    const slash = path.lastIndexOf("/");
    label = html`<span class="tname">${mark}${word}</span
      ><span class="tpath"
        ><span class="fl-dir">${slash >= 0 ? path.slice(0, slash + 1) : ""}</span
        ><span class="fl-base">${slash >= 0 ? path.slice(slash + 1) : path}</span></span
      >`;
  } else if (byDesc) {
    label = html`<span class="arg">${arg}</span>`; // it says what it does itself
  } else {
    label = html`<span class="tname"
        >${live ? html`<span class="livedot">⦿</span>${rows ? "" : " "}` : mark}${word}${
          !rows && input.subagent_type && html` <span class="tsub">${input.subagent_type}</span>`
        }${input.to && html` <span class="tsub">→ ${input.to}</span>`}</span
      >${arg && html`<span class="arg">${arg}</span>`}`;
  }
  return html`<div class=${cls} data-said=${`c${b.id}`} onClick=${onTap}>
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
      res &&
      result &&
      html`<div class=${`tdetail${res.ok ? "" : " bad"}`}>
      ${result}${res.lines > 1 && html` <span class="tlines">· ${res.lines} lines</span>`}
    </div>`
    }
  </div>`;
}

// `stamp`: show when a peer message arrived: the rule above it (report.js `Woke`) gives no time.
/** @param {{ turn: TranscriptTurn, i: number, upCount: number, canCode: boolean, stamp?: boolean }} props `i`: its index in the full branch, which names its parts for Find (`turnSaid`, find.js) */
export function Turn({ turn, i, upCount, canCode, stamp = false }) {
  if (turn.compactSummary) return html`<${CompactRow} turn=${turn} />`;

  if (turn.command) {
    // Single-line template: .bubble is pre-wrap, so template newlines would render.
    return html`<div class="turn">
      <div class="bubble user" data-said=${`t${i}`} ...${lpProps(lpStartCopyOnly(turn.command))}>${commandBody(turn.command)}</div>
    </div>`;
  }

  if (turn.bash) {
    return html`<${BashTurn} bash=${turn.bash} said=${`t${i}`} at=${turn.at} upCount=${upCount} canCode=${canCode} />`;
  }

  // Another session's message, not typed by the human: never a user bubble, no menu. An idle
  // ping says nothing the owner can use.
  if (turn.teammate) {
    const reports = turn.teammate.filter((m) => !isIdlePing(m));
    if (!reports.length) return null;
    return html`<div class="turn">
      ${reports.map((m, n) => html`<${TeammateRow} key=${n} msg=${m} said=${`m${i}:${n}`} at=${stamp ? turn.at : undefined} />`)}
    </div>`;
  }

  // Notices and interrupt markers aren't typed messages: a dim line, never a user bubble.
  if (turn.taskNotice) return html`<div class="turn"><div class="sysline" data-said=${`t${i}`}>↳ ${turn.taskNotice}</div></div>`;
  const marker = turnMarkerText(turn);
  if (marker) {
    return html`<div class="turn"><div class="sysline">⊘ ${/^\[Request interrupted by user/.test(marker) ? "You stopped Claude here" : marker.replace(/^\[|\]$/g, "")}</div></div>`;
  }

  const role = turn.role === "user" ? "user" : "assistant";
  const els = [];
  const blocks = turn.content || [];
  const images = blocks.flatMap((b) => (b.type === "image" && b.ref ? [imageSrc(b.ref)] : []));
  const drawn = (/** @type {{ ref?: string }} */ b) =>
    b.ref ? html`<${TranscriptImage} key=${imageSrc(b.ref)} src=${imageSrc(b.ref)} />` : html`<div class="imgmark">Image unavailable</div>`;
  // Claude Code records a user turn's caption before its images; an attachment send shows its
  // images first while it's sending, so landing keeps that order.
  if (role === "user") {
    const images = blocks.flatMap((b) => (b.type === "image" ? [drawn(b)] : []));
    const files = blocks.flatMap((b) => (b.type === "text" ? attachedFiles(b.text).map(({ name }) => name) : []));
    if (images.length || files.length) els.push(html`<${Attached} images=${images} files=${files} />`);
  }
  for (const [n, b] of blocks.entries()) {
    if (b.type === "image") {
      if (role === "assistant") els.push(drawn(b));
      continue;
    }
    // Captions arrive prefixed with "[Image #N]" and "[File: <path>]": strip them for display only,
    // the menu and a rewind need the raw text.
    const shown = b.type === "text" ? (role === "user" ? stripAttachmentPrefix(b.text) : b.text) : "";
    if (b.type === "text" && shown && shown.trim()) {
      // User text stays literal: it's what you typed.
      els.push(
        role === "assistant"
          ? html`<div
              class="bubble assistant md"
              data-said=${`t${i}:${n}`}
              onClick=${(/** @type {import("./markup.js").ElementEvent<MouseEvent>} */ e) => assistantTap(e, b.text)}
              ...${lpProps(lpStartAsst(b.text))}
              dangerouslySetInnerHTML=${{ __html: md(shown, bubbleWidth.value) }}
            ></div>`
          : html`<div
              class="bubble user"
              data-said=${`t${i}:${n}`}
              ...${lpProps(lpStart({ text: b.text, at: turn.at, upCount, canCode, images }))}
            >${shown}</div>`,
      );
    } else if (b.type === "tool_use") {
      // An answered question draws as question and answer. An unanswered, declined or unparseable
      // one has no `qa` and keeps the chip.
      if (b.qa) {
        for (const [k, p] of b.qa.entries()) {
          els.push(
            html`<div class="qa-q" data-said=${`q${b.id}:${k}`}>${p.q}</div><div class="qa-a" data-said=${`a${b.id}:${k}`}>${p.a}</div>`,
          );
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

/** The line that says Claude is at it. @param {{ state: string, meta?: string, quiet?: boolean, children?: unknown }} props `quiet`: not Claude's doing yet */
export const LiveHead = ({ state, meta = "", quiet = false, children = false }) =>
  html`<div class=${`live-head${quiet ? " quiet" : ""}`}><span class="ldot"></span><span class="live-state">${state}</span><span class="live-meta">${meta}</span>${children}</div>`;

/**
 * Under a message on its way, where the live row (report.js) will stand: what the message is waiting on,
 * then Claude at work. Never in the bubble, which would grow and shrink with it.
 * @param {{ since: number, waiting: { sentAt: number, restoring?: boolean } | null, working: boolean }} props `waiting`: the bridge hasn't confirmed it
 */
export function SendState({ since, waiting, working }) {
  useTick(true);
  const now = Date.now();
  if (waiting?.restoring)
    return html`<div class="live-wrap"><div class="live-tap"><${LiveHead} state="Restoring the session" quiet /></div></div>`;
  // Under a second it says nothing: nearly every send is over by then, and Claude hasn't heard of it yet.
  const slow = waiting && sendingLabel(now - waiting.sentAt);
  if (!slow && !working) return null;
  const [state, meta] = slow
    ? slow.split(" · ")
    : ["Working", Number.isNaN(since) ? "" : fmtElapsed(Math.max(0, Math.floor((now - since) / 1000)))];
  return html`<div class=${`live-wrap${waiting && !slow ? " unheard" : ""}`}><div class="live-tap"><${LiveHead} state=${slow ? "Sending" : state} meta=${meta} quiet=${!!slow} /></div></div>`;
}
