// Home: the inbox list.
import { useRef, useLayoutEffect, useState } from "preact/hooks";
import { signal } from "@preact/signals";
import { formatTimeAgo } from "/time-ago.js";
import { formatWakeIn } from "/wake-format.js";
import { html } from "./markup.js";
import { error, inboxAware, inboxStale, launching, launchNotice, pickerLaunch, sessions, showNewSession, tick } from "./state.js";
import { NO_RESPONSE } from "./net.js";
import { dotStyle, HOME_SECTIONS, homeSection, listTitle } from "./session-format.js";
import { open } from "./data.js";
import { SessionFailures } from "./send-failures.js";
import { enablePush, pushEligible } from "./push.js";
import { connect } from "./stream.js";
import { rowPress } from "./press.js";
import { ConnPill } from "./waiting.js";
import { workflowCount, workflowStalled } from "./agents.js";
import { openShell } from "./shell.js";
import { openHistory } from "./history.js";
import { launchSession, openNewSession } from "./new-session.js";

// Starts collapsed on every launch: this section is an archive, not a queue.
const showDone = signal(false);

// Mirrors the static boot spinner in index.html exactly, so it doesn't jump or restart
// mid-spin when Preact mounts over it.
export function Spinner() {
  return html`
    <div class="center">
      <div class="spinner"></div>
      <div class="loadtext">connecting</div>
    </div>
  `;
}

export function Unavailable() {
  return html`
    <div class="center login">
      <h1 class="brand">portkey</h1>
      <div class="err">${error.value || NO_RESPONSE}</div>
      <button class="primary" onClick=${connect}>Retry</button>
    </div>
  `;
}

// The list's scroll offset, restored when it re-mounts. An offset, not a row: the list re-sorts
// between visits. A fresh launch starts at the top, where what needs attention sorts.
let listScrollTop = 0;
// Past this offset Home's big header has mostly left; the pinned compact bar takes over.
const COMPACT_HEAD_AT = 40;

export function List() {
  const all = sessions.value;
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [compact, setCompact] = useState(listScrollTop > COMPACT_HEAD_AT);
  // Layout effect: before paint, so the list never flashes its top.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && listScrollTop > 0) el.scrollTop = listScrollTop;
    // A clamp to 0 (the list shrank while away) fires no scroll event to correct the seed.
    if (el) setCompact(el.scrollTop > COMPACT_HEAD_AT);
  }, []);
  // Grouped by displayed section (`displaySection`, shared/sync.js): a row's status is fresher
  // than its section tag, which trails the daemon's 3s snapshot, so a just-sent session files
  // under Running at once. Rows without `inbox` (idle panes, archived) don't show here.
  const inboxGroups = HOME_SECTIONS.map(([key, title]) => {
    // Keeps the server's order: deriveSections owns the sort, shared with the sidebar.
    const rows = all.filter((s) => homeSection(s) === key);
    return { key, title, rows };
  }).filter((g) => g.rows.length > 0);
  // `tick` redraws the list each minute but trails the clock: a countdown rounds up, so a new 4h snooze read 5h.
  const now = Math.max(tick.value, Date.now());
  /** @param {import("../../types").SessionRow} s */
  const renderInboxRow = (s) => {
    const ib = s.inbox;
    if (!ib) return null; // homeSection files only rows with `inbox`
    // The sub-line leaves out the summary on purpose: a truncated first prompt reads as bloat
    // beside the repo label every row already needs.
    const parked = ib.section === "parked";
    const blocked = ib.note != null;
    // A family member drops a repo it shares with the family's original, leaving the room to
    // the detail.
    const familyRepo = ib.group && ib.group.id !== s.id && all.find((r) => r.id === ib.group?.id)?.repo;
    const repo = familyRepo === s.repo ? "" : s.repo === "~" ? "home" : s.repo;
    // Background work names itself whatever the status, so a session that looks idle shows it
    // isn't. A service reads as one, never as a wait.
    const bg = s.background;
    const bgProgress = bg && bg.kind === "workflow" && bg.progress;
    const bgStalled = bgProgress && workflowStalled(bgProgress, tick.value);
    const bgDetail = !bg
      ? ""
      : bg.kind === "workflow"
        ? bgProgress
          ? // the count first, so truncation drops the phase name, never the count
            [workflowCount(bgProgress), bgProgress.phase].filter(Boolean).join(" · ")
          : `🧩 ${bg.label}`
        : bg.kind === "agents"
          ? `🤖 ${(bg.count ?? 0) > 1 ? `${bg.count} agents · ` : ""}${bg.label}`
          : bg.kind === "service"
            ? `serving · ${bg.label}`
            : // mid-turn the name's ⏳ mark is suppressed, so the sub-line carries it instead
              `${s.status === "running" ? "⏳ " : ""}${bg.label}`;
    const detail = parked ? (blocked ? ib.note : ib.wakeAt ? `in ${formatWakeIn(ib.wakeAt, now)}` : "") : bgDetail;
    const isOriginal = ib.group?.id === s.id;
    const familyName = ib.group && !isOriginal ? ib.group.label : "";
    const sub = familyName || repo || detail;
    // Marks prefix the name: a reserved dot column read as an empty gutter. They mark the
    // exception, never the section's default: a running row in Running carries none, while ⏳
    // says "looks running, the AI is done".
    // A `pending` on a running session is a stale snapshot: the verb that started the turn
    // answered it.
    const pending = s.status === "running" ? null : s.pending;
    const mark = parked
      ? html`<span class="markglyph">${blocked ? "✗" : "☾"}</span>`
      : pending
        ? html`<span class="markdot" style=${dotStyle(s)}></span>`
        : null;
    const zap = s.unread && html`<span class="zapmark" title="unread">⚡</span>`;
    // Not mid-turn, where ⏳ contradicts nothing (as in `desiredPrefix`), nor for a service,
    // which hands the turn back.
    const script = s.status !== "running" && (s.pendingScripts ?? 0) > 0 && !(bg && bg.kind === "service");
    return html`
      <button
        type="button"
        class="row inboxrow ${ib.section === "done" ? "done" : ""} ${ib.group ? "grouped" : ""}"
        key=${s.id}
        style=${ib.group && { "--group-color": ib.group.color }}
        ...${rowPress(s)}
        onContextMenu=${(/** @type {Event} */ e) => e.preventDefault()}
      >
        <span class="grow">
          <span class="name ${isOriginal ? "familyname" : ""}"
            >${zap}${mark}${ib.woken && html`<span class="wokemark" title="snooze came due">⏰</span>`}${
              script && html`<span class="scriptmark" title="waiting on background work">⏳</span>`
            }${listTitle(s)}</span
          >
          ${
            sub &&
            html`<span class="sub"
            >${familyName && html`<span class="familyname">${familyName}</span>${repo && " · "}`}${repo}${
              detail &&
              html`${familyName || repo ? " · " : ""}${bgProgress ? "🧩 " : ""}${
                bgStalled && html`<span class="warn">stalled ${formatTimeAgo(bgProgress.lastAt, { now: tick.value })}</span> · `
              }${detail}`
            }</span
          >`
          }
        </span>
        ${
          pending &&
          html`<span class="pendingbadge ${pending === "question" ? "q" : "a"}"
          >${pending === "question" ? "answer" : pending === "dialog" ? "respond" : "approve"}</span
        >`
        }
        <span class="age">${formatTimeAgo(new Date(ib.since).toISOString(), { now: tick.value })}</span>
      </button>`;
  };
  const newBtnClass = "newbtn" + (pickerLaunch.value && !pickerLaunch.value.error ? " pending" : "");
  return html`
    <div class="screen">
      <div
        class="scroll"
        ref=${scrollRef}
        onScroll=${(/** @type {import("./markup.js").ElementEvent} */ e) => {
          listScrollTop = e.currentTarget.scrollTop;
          setCompact(listScrollTop > COMPACT_HEAD_AT);
        }}
      >
        <div class=${"compactbar" + (compact ? " on" : "")}>
          <span class="compacttitle">portkey<${ConnPill} list=${true} /></span>
          <button class=${newBtnClass} onClick=${openNewSession} aria-label="New session">+</button>
        </div>
        <div class="listhead">
          <h1>portkey<${ConnPill} list=${true} /></h1>
          ${
            pushEligible.value &&
            html`<button class="bellbtn" onClick=${enablePush} aria-label="Enable notifications">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.7 21a2 2 0 0 1-3.4 0" />
            </svg>
          </button>`
          }
          <button class="histbtn" onClick=${openHistory} aria-label="Session history">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 3" />
            </svg>
          </button>
          <button class="shellbtn" onClick=${openShell} aria-label="Shell">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 7l5 5-5 5" />
              <path d="M12 17h7" />
            </svg>
          </button>
          <button
            class=${newBtnClass}
            onClick=${openNewSession}
            aria-label="New session"
            aria-description=${pickerLaunch.value && !pickerLaunch.value.error ? `launching ${pickerLaunch.value.label}` : undefined}
          >
            +
          </button>
        </div>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${launching.value && html`<div class="sub" style="padding:4px 4px 10px">launching ${launching.value}…</div>`}
        ${
          pickerLaunch.value &&
          !pickerLaunch.value.error &&
          !showNewSession.value &&
          html`<div class="sub" role="status" style="padding:4px 4px 10px">launching ${pickerLaunch.value.label}…</div>`
        }
        ${
          launchNotice.value &&
          html`<div class=${"launchnotice" + (launchNotice.value.error ? " failed" : "")} role=${launchNotice.value.error ? "alert" : "status"}>
          <button
            type="button"
            class="lnmain"
            onClick=${() => {
              const n = launchNotice.value;
              launchNotice.value = null;
              if (!n) return;
              if (n.error) void launchSession(n.repo);
              else if (n.sessionId) open(n.sessionId, { blank: true });
            }}
          >
            ${
              launchNotice.value.error
                ? html`${launchNotice.value.error} · ${launchNotice.value.label}<span class="act">retry</span>`
                : html`${launchNotice.value.label} is ready<span class="act">open</span>`
            }
          </button>
          <button type="button" class="lnclose" aria-label="Dismiss" onClick=${() => (launchNotice.value = null)}>✕</button>
        </div>`
        }
        ${inboxStale.value && html`<div class="staleband">inbox snapshot is stale — showing last known state</div>`}
        ${inboxAware.value && inboxGroups.length === 0 && html`<div class="sub" style="padding:8px">inbox zero — nothing needs you</div>`}
        ${inboxGroups.map(
          (g) => html`
            <div class="group inboxsec" key=${g.key}>
              ${
                g.key === "done"
                  ? html`<button
                    class="repo donesec donetoggle"
                    onClick=${() => (showDone.value = !showDone.value)}
                  >
                    <span class="chev">${showDone.value ? "▾" : "▸"}</span> ${g.title} · ${g.rows.length}
                  </button>`
                  : html`<div
                    class="repo ${
                      g.key === "running"
                        ? "runsec"
                        : g.key !== "needs-you"
                          ? ""
                          : g.rows.some((r) => r.pending || r.status === "waiting")
                            ? "needsyou"
                            : "needsyou soft"
                    }"
                  >
                    ${g.title} · ${g.rows.length}
                  </div>`
              }
              ${(g.key !== "done" || showDone.value) && g.rows.map(renderInboxRow)}
            </div>
          `,
        )}
      </div>
      <${SessionFailures} />
    </div>
  `;
}
