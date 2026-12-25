// docs/background-work.md
import { useRef, useEffect, useState } from "preact/hooks";
import { formatTimeAgo } from "/time-ago.js";
import { html } from "./markup.js";
import { historySession, openSubagent, selectedId, sessions, showAgents, subTranscript, tick, transcript } from "./state.js";
import { closeSubagent, openAgent } from "./data.js";
import { plural } from "./session-format.js";
import { reviewFrom } from "./failed-sends.js";
import { useSwipeBack } from "./swipe-back.js";
import { Turn } from "./turn.js";

// A workflow with no agent finishing this long reads as stalled: across 51 real runs the longest
// healthy gap was 9.5m. Keep equal to WORKFLOW_STALL_MS (core/background-tasks.ts), which picks
// Home's lead by it.
const WORKFLOW_QUIET_MS = 15 * 60_000;

/**
 * @typedef {import("../../types").SubagentSummary} SubagentSummary
 * @typedef {import("../../types").BackgroundTask} BackgroundTask
 * @typedef {import("../../types").WorkflowProgress} WorkflowProgress
 * @typedef {{ at: string | undefined, agent: SubagentSummary, workflow?: undefined }
 *   | { at: string | undefined, workflow: BackgroundTask, agent?: undefined }} Finished
 */

// Without the Tab wrap, focus walks into the session behind the sheet.
/**
 * @param {boolean} active
 * @param {import("preact").RefObject<HTMLElement | null>} titleRef
 * @param {string} container
 * @param {() => void} onClose
 */
function useDialogKeys(active, titleRef, container, onClose) {
  useEffect(() => {
    if (!active) return;
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.key === "Escape") return onClose();
      if (e.key !== "Tab") return;
      const buttons = [...document.querySelectorAll(`${container} button`)].filter((b) => b instanceof HTMLButtonElement);
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (!first || !last) return;
      const atStart = document.activeElement === first || document.activeElement === titleRef.current;
      if (e.shiftKey && atStart) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
}

export const workflowCount = (/** @type {WorkflowProgress} */ p) => (p.total ? `${p.done}/${p.total}` : `${p.done} done`);

/** @param {WorkflowProgress | undefined} p @param {number} now */
export function workflowStalled(p, now) {
  return !!p && now - p.lastAt > WORKFLOW_QUIET_MS;
}

// Background work runs inside its session's Claude process. With none (an archived or History
// session), a "running" agent was killed with it and a pending workflow will never report, whatever
// their own files say.
/**
 * @param {import("../../types").TranscriptPayload | null} t
 * @returns {{ agents: SubagentSummary[], workflows: BackgroundTask[], scripts: BackgroundTask[], ended: BackgroundTask[] }}
 */
function bgParts(t) {
  const review = reviewFrom.value?.id === selectedId.value ? reviewFrom.value : null;
  const session =
    sessions.value.find((s) => s.id === selectedId.value) ||
    review?.session ||
    (historySession.value && historySession.value.id === selectedId.value ? historySession.value : null);
  if (review && !session) return { agents: [], workflows: [], scripts: [], ended: [] };
  const live = !session || session.status === "running" || session.status === "ready" || session.status === "waiting";
  const agents = (t && t.subagents) || [];
  const pending = (t && t.pendingScripts) || [];
  const ended = (t && t.endedWorkflows) || [];
  if (live) {
    return {
      agents,
      workflows: pending.filter((sc) => sc.kind === "workflow"),
      scripts: pending.filter((sc) => sc.kind !== "workflow"),
      ended,
    };
  }
  return {
    agents: agents.map((a) => (a.status === "running" ? { ...a, status: "stopped" } : a)),
    workflows: [],
    scripts: [],
    ended: [
      ...pending.filter((sc) => sc.kind === "workflow").map(/** @returns {BackgroundTask} */ (wf) => ({ ...wf, status: "killed" })),
      ...ended,
    ],
  };
}

/**
 * What the session has going in the background, counted for the pill and the thread's footer.
 * @param {import("../../types").TranscriptPayload | null} t
 */
export function backgroundWork(t) {
  const { agents, workflows, scripts, ended } = bgParts(t);
  const running = agents.filter((a) => a.status === "running").length;
  // A service hands the turn back, so it isn't a ⏳ wait.
  const waits = scripts.filter((sc) => !sc.service).length;
  const services = scripts.length - waits;
  const active = running + workflows.length + scripts.length;
  // What the thread's footer reads as "Waiting on background tasks".
  const waitedOn = [
    ...[...workflows, ...scripts.filter((sc) => !sc.service)].map((sc) => ({
      id: sc.toolUseId,
      at: Date.parse(sc.launchedAt || ""),
    })),
    ...agents.filter((a) => a.status === "running").map((a) => ({ at: Date.parse(a.startedAt || "") })),
  ];
  return { agents, workflows, ended, running, waits, services, active, waitedOn };
}

/**
 * The dock's way into AgentList. With nothing live it shows no count: an all-time total is noise.
 * @param {{ work: ReturnType<typeof backgroundWork> }} props
 */
export function AgentsPill({ work }) {
  const { agents, workflows, ended, running, waits, services, active } = work;
  if (!agents.length && active === 0 && !ended.length) return null;
  const stalled = workflows.filter((wf) => workflowStalled(wf.progress, tick.value)).length;
  const pillLabel =
    active > 0
      ? [
          workflows.length > 0 && `${plural(workflows.length, "workflow")} running${stalled > 0 ? `, ${stalled} stalled` : ""}`,
          running > 0 && `${plural(running, "agent")} running`,
          waits > 0 && `${plural(waits, "wait")} running`,
          services > 0 && `${plural(services, "service")} up`,
        ]
          .filter(Boolean)
          .join(", ")
      : "nothing running";
  return html`<button
    class="agentspill${active > 0 ? "" : " archive"}"
    onClick=${() => (showAgents.value = true)}
    aria-label=${`Background work: ${pillLabel}`}
    aria-haspopup="dialog"
    aria-expanded=${showAgents.value}
  >
    ${
      active > 0
        ? html`${
            workflows.length > 0 &&
            html`<span class="slot">🧩<span class="run${stalled > 0 ? " stalled" : ""}">${workflows.length}</span></span>`
          }${running > 0 && html`<span class="slot">🤖<span class="run">${running}</span></span>`}${
            waits > 0 && html`<span class="slot">⏳<span class="run">${waits}</span></span>`
          }${services > 0 && html`<span class="slot">◉<span class="run">${services}</span></span>`}`
        : html`<span class="slot">${agents.length > 0 ? "🤖" : "🧩"}</span>`
    }<span class="more" aria-hidden="true">+</span>
  </button>`;
}

export function AgentList() {
  const [showOlder, setShowOlder] = useState(false);
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  const open = showAgents.value;
  const close = () => {
    showAgents.value = false;
    setShowOlder(false);
    const pill = document.querySelector(".agentspill");
    if (pill instanceof HTMLElement) pill.focus();
  };
  useEffect(() => {
    if (open && titleRef.current) titleRef.current.focus();
  }, [open]);
  useDialogKeys(open, titleRef, ".sheet[role=dialog]", close);
  if (!open) return null;
  const now = tick.value;
  const t = transcript.value;
  const { agents: list, workflows, scripts, ended } = bgParts(t);
  // With no known boundary a row counts as fresh: hiding a report is worse than one extra row.
  const lastPrompt = t && t.lastPromptAt ? new Date(t.lastPromptAt).getTime() : null;
  const isFreshAt = (/** @type {string | undefined} */ at) => !lastPrompt || !at || new Date(at).getTime() >= lastPrompt;
  const running = list.filter((a) => a.status === "running");
  /** @type {Finished[]} */
  const finished = [
    ...list.filter((a) => a.status !== "running").map((a) => ({ at: a.finishedAt || a.startedAt, agent: a })),
    ...ended.map((wf) => ({ at: wf.endedAt || wf.launchedAt, workflow: wf })),
  ].sort((x, y) => (y.at || "").localeCompare(x.at || ""));
  const fresh = finished.filter((f) => isFreshAt(f.at));
  const notFresh = finished.filter((f) => !isFreshAt(f.at));
  const quiet = fresh.length === 0 && running.length + workflows.length + scripts.length === 0;
  const recent = quiet ? notFresh.slice(0, 3) : [];
  const older = notFresh.slice(recent.length);
  // Prev/next in the drill-in walks the older rows too, so none is unreachable.
  const ordered = [...running, ...finished.filter((f) => f.agent !== undefined).map((f) => f.agent)];
  const ago = (/** @type {string | number | undefined} */ at) => (at ? formatTimeAgo(at, { now }) : "");
  const elapsed = (/** @type {string | undefined} */ at) => formatTimeAgo(at, { now, verbose: true }) || "now";
  const dot = (/** @type {string} */ color) => html`<span class="dot" aria-hidden="true" style=${`background:${color}`}></span>`;
  const warn = (/** @type {string} */ text) => html`<span class="warn">${text}</span>`;
  const bad = (/** @type {string} */ text) => html`<span class="bad">${text}</span>`;
  const join = (/** @type {unknown[]} */ parts) => parts.filter(Boolean).map((part, i) => html`${i > 0 ? " · " : ""}${part}`);
  // `spoken` is real hidden text, not an aria-label on the group: iOS VoiceOver can skip a group
  // whose children are all hidden.
  /**
   * @param {string} key @param {(string | false | null | undefined)[]} spoken @param {string} color
   * @param {string} name @param {import("./markup.js").Markup | string} sub @param {string} time
   */
  const inert = (key, spoken, color, name, sub, time) => html`
    <div class="agent-row script" key=${key}>
      <span class="vh">${spoken.filter(Boolean).join(", ")}</span>
      <span class="inert-body" aria-hidden="true">
        ${dot(color)}
        <span class="grow"><span class="name">${name}</span><span class="sub">${sub}</span></span>
        <span class="when">${time}</span>
        <span class="chev ghost">›</span>
      </span>
    </div>
  `;
  /** @param {SubagentSummary} a @param {boolean} isFresh */
  const agentRow = (a, isFresh) => {
    const live = a.status === "running";
    const stopped = a.status === "stopped";
    const time = live ? a.startedAt && elapsed(a.startedAt) : ago(a.finishedAt);
    return html`
      <button
        type="button"
        class="agent-row"
        key=${a.agentId}
        onClick=${() => openAgent(a, ordered)}
        style=${a.spawnDepth && a.spawnDepth > 1 ? `padding-left:${12 + Math.min(a.spawnDepth - 1, 4) * 14}px` : ""}
      >
        ${dot(live ? "var(--mint)" : isFresh ? "var(--fg)" : "var(--dim)")}
        <span class="grow">
          <span class="name">${a.description || a.agentType}</span>
          <span class="sub">${a.agentType}${stopped ? " · stopped" : html`<span class="vh">, ${live ? "running" : "done"}</span>`}</span>
        </span>
        ${time && html`<span class="when">${time}<span class="vh">${live ? " elapsed" : " ago"}</span></span>`}
        <span class="chev" aria-hidden="true">›</span>
      </button>
    `;
  };
  /** @param {BackgroundTask} sc */
  const scriptRow = (sc) => {
    const monitor = sc.deadline != null;
    const kind = sc.service ? "service" : monitor ? "monitor" : "script";
    return inert(
      sc.toolUseId,
      [
        sc.label,
        sc.service ? "service, up" : `${kind}, running`,
        monitor && sc.lastEvent && `last event: ${sc.lastEvent}`,
        `${elapsed(sc.launchedAt)} elapsed`,
      ],
      "var(--mint)",
      sc.label,
      monitor && sc.lastEvent ? `${kind} · ${sc.lastEvent}` : kind,
      elapsed(sc.launchedAt),
    );
  };
  // The phase goes last, so truncation only ever cuts the phase.
  /** @param {BackgroundTask} wf */
  const workflowRow = (wf) => {
    const p = wf.progress;
    const stalled = workflowStalled(p, now);
    const sub = !p
      ? "🧩 workflow"
      : html`🧩 ${join([stalled && warn(`stalled ${ago(p.lastAt)}`), p.total || p.done > 0 || stalled ? workflowCount(p) : "starting", p.phase])}`;
    return inert(
      wf.toolUseId,
      [
        wf.label,
        p && stalled ? `workflow stalled, no agent finished in ${ago(p.lastAt)}` : "workflow running",
        p && (p.total ? `${p.done} of ${p.total} agents done` : `${p.done} agents done`),
        p && p.phase && `${p.phase} phase`,
        `${elapsed(wf.launchedAt)} elapsed`,
      ],
      stalled ? "var(--peach)" : "var(--mint)",
      wf.label,
      sub,
      elapsed(wf.launchedAt),
    );
  };
  /** @param {BackgroundTask} wf @param {boolean} isFresh */
  const endedRow = (wf, isFresh) => {
    const o = wf.outcome;
    const stopped = wf.status === "killed";
    // Every agent failing is a failed run, whatever the notice's status word says.
    const failed = !!o && o.done === 0 && o.failed > 0;
    // Counts and run time are left out: they don't change what you do next.
    const outcome = stopped ? "stopped" : failed ? "failed" : "completed";
    return inert(
      wf.toolUseId,
      [
        wf.label,
        `workflow ${outcome}${wf.endedAt ? ` ${ago(wf.endedAt)} ago` : ""}`,
        !failed && o && o.failed > 0 && `${o.failed} agents failed`,
      ],
      failed ? "var(--red)" : isFresh ? "var(--fg)" : "var(--dim)",
      wf.label,
      html`🧩 ${join([failed ? bad(outcome) : outcome, !failed && o && o.failed > 0 && bad(`${o.failed} failed`)])}`,
      ago(wf.endedAt),
    );
  };
  const finishedRow = (/** @type {Finished} */ f, /** @type {boolean} */ isFresh) =>
    f.agent ? agentRow(f.agent, isFresh) : endedRow(f.workflow, isFresh);
  const stalledCount = workflows.filter((wf) => workflowStalled(wf.progress, now)).length;
  const liveCount = workflows.length + scripts.length + running.length;
  const finishedCount = finished.length;
  const olderCount = older.length;
  return html`
    <div class="scrim" onClick=${close}>
      <div
        class="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bgwork-title"
        onClick=${(/** @type {Event} */ e) => e.stopPropagation()}
      >
        <div class="sheetgroup">
          <h2 class="vh" id="bgwork-title" tabindex="-1" ref=${titleRef}>Background work</h2>
          <div class="agents-sheet">
            ${
              liveCount > 0 &&
              html`<div class="bgsec run">
              running · ${liveCount}${stalledCount > 0 && html`<span class="warn"> · ${stalledCount} stalled</span>`}
            </div>`
            }
            ${[...workflows].sort((x, y) => Number(workflowStalled(y.progress, now)) - Number(workflowStalled(x.progress, now))).map(workflowRow)}
            ${scripts.map(scriptRow)} ${running.map((a) => agentRow(a, true))}
            ${finishedCount > 0 && html`<div class="bgsec">finished · ${finishedCount}</div>`}
            ${fresh.map((f) => finishedRow(f, true))} ${recent.map((f) => finishedRow(f, false))}
            ${
              olderCount > 0 &&
              html`<button
              type="button"
              class="agent-row older-toggle"
              aria-expanded=${showOlder}
              onClick=${() => setShowOlder(!showOlder)}
            >
              <span class="dot" aria-hidden="true"></span>
              <span class="grow"><span aria-hidden="true">${showOlder ? "▾" : "▸"} </span>${olderCount} earlier</span>
            </button>`
            }
            ${showOlder && older.map((f) => finishedRow(f, false))}
          </div>
          <button class="sheetcancel" onClick=${close}>Close</button>
        </div>
      </div>
    </div>
  `;
}

export function SubagentView() {
  const o = openSubagent.value;
  const [showBrief, setShowBrief] = useState(false);
  // Re-binds on agentId because the root node only exists while `o` is set.
  const { rootRef } = useSwipeBack(closeSubagent, [o ? o.agentId : null]);
  const data = subTranscript.value;
  // Once per open: the last turn holds a finished agent's report. Later refreshes leave the scroll alone.
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const landed = useRef(/** @type {string | null} */ (null));
  useEffect(() => {
    if (!data) return void (landed.current = null);
    if (!o || landed.current === o.agentId) return;
    landed.current = o.agentId;
    const last = scrollRef.current && scrollRef.current.lastElementChild;
    if (last) last.scrollIntoView({ block: "start" });
  }, [data, o ? o.agentId : null]);
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  useEffect(() => {
    if (o && titleRef.current) titleRef.current.focus();
  }, [o ? o.agentId : null]);
  useDialogKeys(!!o, titleRef, ".subagent-view", closeSubagent);

  if (!o) return null;
  const turns = (data && data.turns) || [];
  const opening = turns[0] && turns[0].role === "user" ? turns[0] : null;
  const body = opening ? turns.slice(1) : turns;
  const sibs = o.siblings || [];
  const idx = sibs.findIndex((s) => s.agentId === o.agentId);
  const prev = idx > 0 ? sibs[idx - 1] : null;
  const next = idx >= 0 && idx < sibs.length - 1 ? sibs[idx + 1] : null;
  return html`
    <div class="screen subagent-view" ref=${rootRef} role="dialog" aria-modal="true" aria-labelledby="subagent-title">
      <div class="subagent-head">
        <button class="iconbtn" onClick=${closeSubagent} aria-label="Back to session">‹</button>
        <span class="grow">
          <h2 class="name" id="subagent-title" tabindex="-1" ref=${titleRef}>${o.description || o.agentType}</h2>
          <span class="sub">${o.agentType}</span>
        </span>
      </div>
      <div class="scroll" ref=${scrollRef}>
        ${!data && html`<div class="sub" style="padding:8px">loading…</div>`}
        ${
          opening &&
          html`<div class="brief">
          <button class="brief-toggle" onClick=${() => setShowBrief(!showBrief)}>
            ${showBrief ? "▾" : "▸"} Brief
          </button>
          ${showBrief && html`<${Turn} turn=${opening} upCount=${0} canCode=${false} />`}
        </div>`
        }
        ${body.map((turn, i) => html`<${Turn} key=${i} turn=${turn} upCount=${0} canCode=${false} />`)}
        ${
          data &&
          turns.length === 0 &&
          html`<div class="sub" style="padding:8px">${data.unavailable ? "transcript unavailable" : "no conversation"}</div>`
        }
      </div>
      ${
        (prev || next) &&
        html`<div class="subagent-foot">
        ${
          prev
            ? html`<button class="sibnav" onClick=${() => openAgent(prev, sibs)}><span aria-hidden="true">‹ </span>${prev.description || prev.agentType}</button>`
            : html`<span class="sibnav-spacer"></span>`
        }
        ${
          next
            ? html`<button class="sibnav" onClick=${() => openAgent(next, sibs)}>${next.description || next.agentType}<span aria-hidden="true"> ›</span></button>`
            : html`<span class="sibnav-spacer"></span>`
        }
      </div>`
      }
    </div>
  `;
}
