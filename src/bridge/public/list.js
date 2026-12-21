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
import { SessionFailures } from "./composer.js";
import { enablePush, pushEligible } from "./push.js";
import { connect } from "./stream.js";
import { rowPress } from "./press.js";
import { ConnPill } from "./waiting.js";
import { workflowCount, workflowStalled } from "./agents.js";
import { openShell } from "./shell.js";
import { openHistory } from "./history.js";
import { launchSession, openNewSession } from "./new-session.js";

// Recently-done stays collapsed by default (a day of archives is screen bloat, and the
// section is an archive entry point, not a queue) — tap its header to expand. Not
// persisted: every launch starts collapsed.
const showDone = signal(false);

// Mirrors the static boot spinner in index.html exactly, so when Preact mounts and
// replaces #app the spinner doesn't visibly jump or restart mid-spin.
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

// Last-known scroll offset of the session list, recorded as the user scrolls and
// re-applied when the list re-mounts. Not persisted: it lives for the page's life only.
let listScrollTop = 0;
// Past this offset Home's big header has mostly left; the pinned compact bar takes over.
const COMPACT_HEAD_AT = 40;

export function List() {
  const all = sessions.value;
  // Restore the list's scroll offset on re-mount (back from a session/history/new-session
  // — the list unmounts while a detail screen shows). Offset, not row: the list live-sorts
  // between visits, so an approximate position beats chasing a moved row. Module-level on
  // purpose — a fresh app launch starts at the top, where attention-first sorting belongs.
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [compact, setCompact] = useState(listScrollTop > COMPACT_HEAD_AT);
  // Layout effect: apply before paint, so the list never flashes a top-of-list frame.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && listScrollTop > 0) el.scrollTop = listScrollTop; // browser clamps a too-large offset
    // A clamp to 0 (the list shrank while away) fires no scroll event to correct the seed.
    if (el) setCompact(el.scrollTop > COMPACT_HEAD_AT);
  }, []);
  // Inbox (ADR 0013): rows arrive pre-ordered and pre-sectioned from the server
  // (`inbox.section` per row, payload order = the store's sort) — the client groups
  // by DISPLAYED section: the server tag rerouted between needs-you and running when
  // the row's effective status contradicts it (`displaySection` in shared/sync.js).
  // Status is the fresher fact — the optimistic overlay right after a verb, then the
  // bridge's live capture — while the section tag trails the daemon's 3s snapshot,
  // so a just-sent session files under Running immediately instead of sitting in
  // Needs You until the next snapshot push. Empty sections are omitted; rows
  // without `inbox` (idle panes, History-bound archived) don't show here.
  const inboxGroups = HOME_SECTIONS.map(([key, title]) => {
    // rows keep the server's order within their displayed section: deriveSections owns
    // the sort (needs-you oldest-ignored first), shared with the sidebar
    const rows = all.filter((s) => homeSection(s) === key);
    return { key, title, rows };
  }).filter((g) => g.rows.length > 0);
  /** @param {import("../../types").SessionRow} s */
  const renderInboxRow = (s) => {
    const ib = s.inbox;
    if (!ib) return null; // homeSection files only rows with `inbox`
    // Sub-line = repo + the parked detail (wake countdown / block note) only. The
    // summary is deliberately absent: sections mix repos so every row already pays for
    // a repo label, and truncated first-prompt fragments read as bloat at a glance.
    const parked = ib.section === "parked";
    const blocked = ib.note != null;
    // A family member drops a repo it shares with the family's original: the group name
    // already places it, and the room goes to the detail (a stall, a done count).
    const familyRepo = ib.group && ib.group.id !== s.id && all.find((r) => r.id === ib.group?.id)?.repo;
    const repo = familyRepo === s.repo ? "" : s.repo === "~" ? "home" : s.repo;
    // Background work names itself on the sub-line whatever the status — a workflow by
    // its progress (the same words as the sheet), a script by its label, running agents
    // by count and the newest one's label — so a session that looks idle shows it isn't.
    // A service reads as one, never as a wait.
    const bg = s.background;
    const bgProgress = bg && bg.kind === "workflow" && bg.progress;
    // A stalled workflow leads with it, the same rule as the sheet's row.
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
    const detail = parked ? (blocked ? ib.note : ib.wakeAt ? `in ${formatWakeIn(ib.wakeAt, tick.value)}` : "") : bgDetail;
    // The family's original wears the family color on its own title; its members name it.
    const isOriginal = ib.group?.id === s.id;
    const familyName = ib.group && !isOriginal ? ib.group.label : "";
    const sub = familyName || repo || detail;
    // Marks are inline prefixes of the name (like ⏳/☾/⏰ always were) — a reserved dot
    // column read as an empty gutter on rows with nothing to say. Pending/unread keep
    // the glowing dot, running keeps its mint, parked shows its state glyph.
    // Row marks speak the tmux window-name vocabulary (⚡ unread, ⏳ script-waiting)
    // and mark the EXCEPTION, never the section's default — a running row inside
    // RUNNING carries nothing, ⏳ earns its place by contradicting the section
    // ("looks running, the AI is actually done"). Marks stack (⚡ is the "have I
    // seen it" axis); the only dot left is the pending alarm.
    // A running session can't be waiting on an answer/approve — a lingering
    // `pending` is snapshot staleness (the verb that started the turn consumed it).
    const pending = s.status === "running" ? null : s.pending;
    const mark = parked
      ? html`<span class="markglyph">${blocked ? "✗" : "☾"}</span>`
      : pending
        ? html`<span class="markdot" style=${dotStyle(s)}></span>`
        : null;
    const zap = s.unread && html`<span class="zapmark" title="unread">⚡</span>`;
    // mid-turn ⏳ contradicts nothing — same rule as the window prefix (desiredPrefix);
    // a service hands the turn back, so it never earns the "still working" mark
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
