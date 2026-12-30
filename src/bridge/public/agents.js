// docs/background-work.md
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { formatTimeAgo } from "/time-ago.js";
import { html } from "./markup.js";
import { historySession, openSubagent, selectedId, sessions, showAgents, subTranscript, tick, transcript } from "./state.js";
import { closeSubagent, openAgent } from "./data.js";
import { listTitle, plural, waitName } from "./session-format.js";
import { reviewFrom } from "./failed-sends.js";
import { Turn } from "./turn.js";
import { Thread } from "./report.js";
import { reportBounds } from "./reading-position.js";
import { ThreadSkeleton } from "./waiting.js";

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

/** Whether there is anything to show for it, running or ended. @param {ReturnType<typeof backgroundWork>} work */
export const hasWork = (work) => work.active + work.agents.length + work.ended.length > 0;

/**
 * The old header's way into BackgroundWork. With nothing live it shows no count: an all-time total is noise.
 * @param {{ work: ReturnType<typeof backgroundWork> }} props
 */
export function AgentsPill({ work }) {
  const { agents, workflows, ended, running, waits, services, active } = work;
  if (!agents.length && active === 0 && !ended.length) return null;
  const pillLabel =
    active > 0
      ? [
          workflows.length > 0 && `${plural(workflows.length, "workflow")} running`,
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
  >
    ${
      active > 0
        ? html`${
            workflows.length > 0 && html`<span class="slot">🧩<span class="run">${workflows.length}</span></span>`
          }${running > 0 && html`<span class="slot">🤖<span class="run">${running}</span></span>`}${
            waits > 0 && html`<span class="slot">⏳<span class="run">${waits}</span></span>`
          }${services > 0 && html`<span class="slot">◉<span class="run">${services}</span></span>`}`
        : html`<span class="slot">${agents.length > 0 ? "🤖" : "🧩"}</span>`
    }<span class="more" aria-hidden="true">+</span>
  </button>`;
}

/** A line of output shouted in capitals, as builds and deploys write theirs. @param {string} text */
const spoken = (text) => text.replace(/^[A-Z]{6,}\b/, (word) => word[0] + word.slice(1).toLowerCase());

/** Everything the session has going apart from the conversation, over it as the changed files are. */
export function BackgroundWork() {
  const [showOlder, setShowOlder] = useState(false);
  const now = tick.value;
  const t = transcript.value;
  const { agents, workflows, scripts, ended } = bgParts(t);
  // With no known boundary a row counts as fresh: hiding a report is worse than one extra row.
  const lastPrompt = t?.lastPromptAt ? new Date(t.lastPromptAt).getTime() : null;
  const isFresh = (/** @type {Finished} */ f) => !lastPrompt || !f.at || new Date(f.at).getTime() >= lastPrompt;
  const running = agents.filter((a) => a.status === "running");
  /** @type {Finished[]} */
  const finished = [
    ...agents.filter((a) => a.status !== "running").map((a) => ({ at: a.finishedAt || a.startedAt, agent: a })),
    ...ended.map((wf) => ({ at: wf.endedAt || wf.launchedAt, workflow: wf })),
  ].sort((x, y) => (y.at || "").localeCompare(x.at || ""));
  const live = running.length + workflows.length + scripts.length;
  const fresh = finished.filter(isFresh);
  const shown = fresh.length || live ? fresh : finished.slice(0, 3);
  const older = finished.filter((f) => !shown.includes(f));
  // Prev/next in an agent's own page walks the older ones too, so none is unreachable.
  const ordered = [...running, ...finished.flatMap((f) => f.agent ?? [])];
  /**
   * @param {string} key @param {string} name @param {import("./markup.js").Markup | string} note
   * @param {string | undefined} at when it started, or ended @param {SubagentSummary} [agent] what opens
   */
  const row = (key, name, note, at, agent) => {
    const inner = html`<span class="grow"><span class="name">${name}</span>${note && html`<span class="note">${note}</span>`}</span>
      <span class="when">${at ? formatTimeAgo(at, { now }) : ""}</span>${agent ? html`<span class="chev" aria-hidden="true"></span>` : html`<span class="nochev"></span>`}`;
    const deep = Math.min((agent?.spawnDepth ?? 1) - 1, 4);
    return agent
      ? html`<button class="workrow" key=${key} style=${deep > 0 ? `padding-left:${16 + deep * 14}px` : ""} onClick=${() => openAgent(agent, ordered)}>${inner}</button>`
      : html`<div class="workrow" key=${key}>${inner}</div>`;
  };
  const agentRow = (/** @type {SubagentSummary} */ a) =>
    row(
      a.agentId,
      a.description || a.agentType,
      a.status === "stopped" ? "Agent, stopped" : "Agent",
      a.status === "running" ? a.startedAt : a.finishedAt,
      a,
    );
  const workflowRow = (/** @type {BackgroundTask} */ wf) => {
    const p = wf.progress;
    const note = !p
      ? ""
      : p.total
        ? `${p.done} of ${plural(p.total, "agent")} done`
        : p.done
          ? `${plural(p.done, "agent")} done`
          : "Starting";
    return row(wf.toolUseId, wf.label, note, wf.launchedAt);
  };
  const scriptRow = (/** @type {BackgroundTask} */ sc) =>
    row(
      sc.toolUseId,
      waitName(sc.label).replace(/^waiting/, "Waiting"),
      sc.deadline != null && sc.lastEvent ? spoken(sc.lastEvent) : "",
      sc.launchedAt,
    );
  const finishedRow = (/** @type {Finished} */ f) => {
    if (f.agent) return agentRow(f.agent);
    const wf = f.workflow;
    const o = wf.outcome;
    // Every agent failing is a failed run, whatever the notice's status word says.
    const failed =
      o &&
      o.failed > 0 &&
      html`<span class="bad">${o.done ? `${o.failed} of ${plural(o.done + o.failed, "agent")} failed` : "Failed"}</span>`;
    return row(wf.toolUseId, wf.label, wf.status === "killed" ? "Stopped" : failed || "", f.at);
  };
  const section = (/** @type {string} */ name, /** @type {number} */ n, /** @type {unknown} */ rows) =>
    n > 0 && html`<section class=${`work-${name.toLowerCase()}`}><h3>${name} ${n}</h3>${rows}</section>`;
  const session = sessions.value.find((s) => s.id === selectedId.value) ?? historySession.value;
  return html`<div class="screen work-view">
    <div class="subagent-head">
      <button class="iconbtn" onClick=${() => (showAgents.value = false)} aria-label="Back to session">‹</button>
      <span class="grow"><h2 class="name">Background work</h2>${session && html`<span class="sub">${listTitle(session)}</span>`}</span>
    </div>
    <div class="scroll">
      ${section("Running", live, [workflows.map(workflowRow), scripts.map(scriptRow), running.map(agentRow)])}
      ${section("Finished", finished.length, [
        shown.map(finishedRow),
        older.length > 0 &&
          (showOlder
            ? older.map(finishedRow)
            : html`<button class="workrow older" onClick=${() => setShowOlder(true)}>${older.length} older<span class="chev" aria-hidden="true"></span></button>`),
      ])}
      ${!live && !finished.length && html`<p class="sub-none">Nothing in the background.</p>`}
    </div>
  </div>`;
}

/** What it was told to do: long, and written by Claude. @param {{ turn: import("../../types").SlimTurn }} props */
function Brief({ turn }) {
  const [open, setOpen] = useState(false);
  return html`<div class="wfold-wrap brief">
    <div class="wfold" role="button" tabindex="0" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <span>What it was asked</span><span class=${`chev${open ? " open" : ""}`}></span>
    </div>
    ${open && html`<${Turn} turn=${turn} upCount=${0} canCode=${false} />`}
  </div>`;
}
const NO_REWINDS = new Map();

/** A subagent's own thread, read as the session's is. */
export function SubagentView() {
  const o = openSubagent.value;
  const data = subTranscript.value;
  const turns = data?.turns ?? [];
  const agent = transcript.value?.subagents?.find((a) => a.agentId === o?.agentId);
  const live = agent?.status === "running";
  const at = live ? agent?.startedAt : agent?.finishedAt;
  const since = at ? formatTimeAgo(at, { now: tick.value }) : "";
  // Once per open: at its report when it has one, else at its end. Later refreshes leave the scroll alone.
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const landed = useRef(/** @type {string | null} */ (null));
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!data) return void (landed.current = null);
    if (!o || !el || landed.current === o.agentId) return;
    landed.current = o.agentId;
    el.scrollTop = (!live && reportBounds(el)?.start) || el.scrollHeight;
  }, [data, o?.agentId]);
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  useEffect(() => {
    if (o && titleRef.current) titleRef.current.focus();
  }, [o?.agentId]);
  useDialogKeys(!!o, titleRef, ".subagent-view", closeSubagent);

  if (!o) return null;
  const sibs = o.siblings || [];
  const idx = sibs.findIndex((s) => s.agentId === o.agentId);
  const prev = idx > 0 ? sibs[idx - 1] : null;
  const next = idx >= 0 && idx < sibs.length - 1 ? sibs[idx + 1] : null;
  /** @param {SubagentSummary} a @param {string} way */
  const sibling = (a, way) =>
    html`<button class=${`sibnav ${way}`} onClick=${() => openAgent(a, sibs)}><span class="chev" aria-hidden="true"></span><span>${a.description || a.agentType}</span></button>`;
  return html`
    <div class="screen subagent-view" role="dialog" aria-modal="true" aria-labelledby="subagent-title">
      <div class="subagent-head">
        <button class="iconbtn" onClick=${closeSubagent} aria-label="Back to session">‹</button>
        <span class="grow">
          <h2 class="name" id="subagent-title" tabindex="-1" ref=${titleRef}>${o.description || o.agentType}</h2>
          <span class=${`sub${live ? " run" : ""}`}>${live ? `Running${since && ` · ${since}`}` : agent?.status === "stopped" ? "Stopped" : `Finished${since && ` · ${since} ago`}`}</span>
        </span>
      </div>
      <div class="scroll" ref=${scrollRef}>
        ${!data && html`<${ThreadSkeleton} />`}
        ${
          turns.length > 0 &&
          html`<${Thread} key=${o.agentId} agent=${o.agentId} items=${turns.map((turn, i) => ({ turn, i }))} live=${live} beforeLive=${null} needsYou=${false} upBy=${NO_REWINDS} editAfter=${[]} partial=${true} searchHit=${null} background=${null}
            brief=${(/** @type {import("../../types").SlimTurn} */ turn) => html`<${Brief} turn=${turn} />`} />`
        }
        ${data && !turns.length && html`<div class="sub-none">${data.unavailable ? "Its conversation can’t be read." : "It hasn’t said anything yet."}</div>`}
      </div>
      ${(prev || next) && html`<div class="subagent-foot">${prev && sibling(prev, "prev")}${next && sibling(next, "next")}</div>`}
    </div>
  `;
}
