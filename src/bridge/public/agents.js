// Background work (docs/background-work.md): the agents sheet and one subagent's
// conversation.
import { useRef, useEffect, useState } from "preact/hooks";
import { formatTimeAgo } from "/time-ago.js";
import { html } from "./markup.js";
import { historySession, openSubagent, selectedId, sessions, showAgents, subTranscript, tick, transcript } from "./state.js";
import { closeSubagent, openAgent } from "./data.js";
import { reviewFrom } from "./failed-sends.js";
import { useSwipeBack } from "./swipe-back.js";
import { Turn } from "./turn.js";

// A workflow with no agent finishing this long reads as stalled. Across 51 real runs the
// longest healthy gap was 9.5m (the wait for the first agent); runs whose agents all
// failed finished none, and retries alone never count as progress. Mirrors the server's
// WORKFLOW_STALL_MS (core/background-tasks.ts), which picks Home's lead by it.
const WORKFLOW_QUIET_MS = 15 * 60_000;

/**
 * @typedef {import("../../types").SubagentSummary} SubagentSummary
 * @typedef {import("../../types").BackgroundTask} BackgroundTask
 * @typedef {import("../../types").WorkflowProgress} WorkflowProgress
 * @typedef {{ at: string | undefined, agent: SubagentSummary, workflow?: undefined }
 *   | { at: string | undefined, workflow: BackgroundTask, agent?: undefined }} Finished a finished agent or an ended workflow
 */

// Modal keyboard rules for a sheet or push: Escape closes, and Tab wraps between the
// container's first and last buttons (Shift+Tab from the focused title too), so focus
// can't walk into the session behind it.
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
      const buttons = [.../** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(`${container} button`))];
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

// "91/165" when the total was read off Claude Code's screen this time, else "91 done".
export const workflowCount = (/** @type {WorkflowProgress} */ p) => (p.total ? `${p.done}/${p.total}` : `${p.done} done`);

/** @param {WorkflowProgress | undefined} p @param {number} now */
export function workflowStalled(p, now) {
  return !!p && now - p.lastAt > WORKFLOW_QUIET_MS;
}

// Background work runs inside its session's Claude process: with none (an archived or
// History session) a "running" agent was killed with it and a pending workflow will never
// report, whatever their own files say. Scripts and monitors are dropped; the rest are
// shown stopped.
/**
 * @param {import("../../types").TranscriptPayload | null} t
 * @returns {{ agents: SubagentSummary[], workflows: BackgroundTask[], scripts: BackgroundTask[], ended: BackgroundTask[] }}
 */
export function bgParts(t) {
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

export function AgentList() {
  const [showOlder, setShowOlder] = useState(false);
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  const open = showAgents.value;
  const close = () => {
    showAgents.value = false;
    setShowOlder(false);
    // Hand focus back to the pill that opened the sheet, not to <body>.
    const pill = /** @type {HTMLElement | null} */ (document.querySelector(".agentspill"));
    if (pill) pill.focus();
  };
  useEffect(() => {
    if (open && titleRef.current) titleRef.current.focus();
  }, [open]);
  useDialogKeys(open, titleRef, ".sheet[role=dialog]", close);
  if (!open) return null;
  const now = tick.value;
  const t = transcript.value;
  const { agents: list, workflows, scripts, ended } = bgParts(t);
  // Boundary unknown (no prompt yet / no finish time) → err toward fresh: hiding a report
  // is worse than one extra row.
  const lastPrompt = t && t.lastPromptAt ? new Date(t.lastPromptAt).getTime() : null;
  const isFreshAt = (/** @type {string | undefined} */ at) => !lastPrompt || !at || new Date(at).getTime() >= lastPrompt;
  const running = list.filter((a) => a.status === "running");
  // Finished agents and ended workflows interleave, newest first.
  /** @type {Finished[]} */
  const finished = [
    ...list.filter((a) => a.status !== "running").map((a) => ({ at: a.finishedAt || a.startedAt, agent: a })),
    ...ended.map((wf) => ({ at: wf.endedAt || wf.launchedAt, workflow: wf })),
  ].sort((x, y) => (y.at || "").localeCompare(x.at || ""));
  const fresh = finished.filter((f) => isFreshAt(f.at));
  const notFresh = finished.filter((f) => !isFreshAt(f.at));
  // With nothing running or new, the newest few stay open instead of one collapsed row.
  const quiet = fresh.length === 0 && running.length + workflows.length + scripts.length === 0;
  const recent = quiet ? notFresh.slice(0, 3) : [];
  const older = notFresh.slice(recent.length);
  // Drill-in prev/next walks the DISPLAY order, older included, so nothing is unreachable.
  const ordered = [...running, ...finished.filter((f) => f.agent !== undefined).map((f) => f.agent)];
  const ago = (/** @type {string | number | undefined} */ at) => (at ? formatTimeAgo(at, { now }) : "");
  const elapsed = (/** @type {string | undefined} */ at) => formatTimeAgo(at, { now, verbose: true }) || "now";
  const dot = (/** @type {string} */ color) => html`<span class="dot" aria-hidden="true" style=${`background:${color}`}></span>`;
  const warn = (/** @type {string} */ text) => html`<span class="warn">${text}</span>`;
  const bad = (/** @type {string} */ text) => html`<span class="bad">${text}</span>`;
  const join = (/** @type {unknown[]} */ parts) => parts.filter(Boolean).map((part, i) => html`${i > 0 ? " · " : ""}${part}`);
  // Every row has Home's shape: dot, name, one short sub-line, a time on the right (elapsed
  // under Running, time since under Finished — the section says which), › when tappable.
  // Dots: mint running, white new since your last prompt, dim older; peach only warns.
  // Inert rows (no drill-in target) are divs with an invisible chevron so times line up,
  // and carry their sentence as visually-hidden text with the visible parts aria-hidden:
  // one screen-reader stop. Real text, not an aria-label on a group — iOS VoiceOver can
  // skip a group whose children are all hidden.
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
  // A monitor's latest event is its progress; a plain script has only its label.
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
  // A live workflow's sub-line: a stall first, then agents done, then the phase, so
  // truncation only ever cuts the phase. No planned total is recorded while a run lives.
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
    // Only the outcome: how it ended and whether agents failed. Counts and run time don't
    // change what you do next.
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

// Subagent drill-in — a full-screen push over the detail rendering the agent's conversation
// through the existing Turn. The opening user turn (the task brief) is collapsed under a
// ▸ Brief toggle; the footer steps across sibling agents; the back chevron returns to the
// session. Refreshed by the same SSE wake + 15s poll as the list.
export function SubagentView() {
  const o = openSubagent.value;
  const [showBrief, setShowBrief] = useState(false);
  // Swipe-right-to-go-back closes the drill-in. Re-binds when a drill-in opens (dep on
  // agentId): the root node only exists while `o` is set.
  const { rootRef } = useSwipeBack(closeSubagent, [o ? o.agentId : null]);
  const data = subTranscript.value;
  // Land on the last turn once per open: a finished agent's report sits there, below every
  // tool call it took to get it. Later refreshes leave the scroll alone.
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const landed = useRef(/** @type {string | null} */ (null));
  useEffect(() => {
    if (!data) return void (landed.current = null);
    if (!o || landed.current === o.agentId) return;
    landed.current = o.agentId;
    const last = scrollRef.current && scrollRef.current.lastElementChild;
    if (last) last.scrollIntoView({ block: "start" });
  }, [data, o ? o.agentId : null]);
  // Focus follows the push: the drill-in's title, once per agent opened.
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  useEffect(() => {
    if (o && titleRef.current) titleRef.current.focus();
  }, [o ? o.agentId : null]);
  useDialogKeys(!!o, titleRef, ".subagent-view", closeSubagent);

  if (!o) return null;
  const turns = (data && data.turns) || [];
  // Opening user turn = the task brief; the rest is the agent's actual work.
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
